// What has been sent to an agent and is not in the transcript yet. It is shown at the end of
// the talk meanwhile, and kept on this device, so that nothing typed is lost.
// The queue key identifies an agent session. Only the HTTP request addresses a tmux pane.

import { useSyncExternalStore } from "react";
import { api, ApiError, idPath, type Item } from "../api";
import { readPref, removePref, writePref } from "../prefs";
import { strings } from "../strings";
import { draftText, pendingCodex, saveDraft, type Target } from "./destination";

export interface Sent {
  id: string;
  text: string;
  /** The last item of the talk when it was sent: the transcript can only have it after that one. */
  after: string | null;
  /** Items that equal messages sent before it have taken. */
  skip: string[];
  /** The server has taken it. */
  posted: boolean;
}

/** A message as the transcript gives it back may have other line ends and spaces, and Claude Code
 *  writes its own mark in place of a picture's path. */
const bare = (text: string) =>
  text
    .replace(/\[Image #\d+\]|\/\S+\.(?:png|jpe?g|gif|webp)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();

/** Which items of the talk are messages that were sent (item id → sent id), and which are still to come. */
export function match(entries: Sent[], items: Item[]): { left: Sent[]; claimed: Map<string, string> } {
  const claimed = new Map<string, string>();
  const left: Sent[] = [];
  for (const entry of entries) {
    const from = entry.after === null ? 0 : items.findIndex((item) => item.id === entry.after) + 1;
    // Waiting behind another POST, or still missing the page with the boundary:
    // an older identical user message is not evidence that this one was sent.
    if (!entry.posted || (entry.after !== null && from === 0)) {
      left.push(entry);
      continue;
    }
    const wanted = bare(entry.text);
    let found: string | undefined;
    for (let i = from; i < items.length && !found; i++) {
      const item = items[i];
      if (item.kind === "user" && !claimed.has(item.id) && !entry.skip.includes(item.id) && bare(item.text) === wanted) found = item.id;
    }
    if (found) claimed.set(found, entry.id);
    else left.push(entry);
  }
  return { left, claimed };
}

const NONE: Sent[] = [];
const lists = new Map<string, Sent[]>();
const errors = new Map<string, string>();
// The head may already be at the server. Everything behind it is still cancellable.
interface Job {
  entry: Sent;
  destination?: Destination;
  started?: boolean;
  unlisten?: () => void;
}
const queues = new Map<string, Job[]>();
// Several views can be looking at one process. A pending address has no safe second recipient.
const pendingPosts = new Map<string, string>();
const boxes = new Map<string, Set<(text: string) => void>>();
const listeners = new Set<() => void>();
let returned = 0;
let count = 0;
/** A page that is reloaded or closed breaks its requests, which says nothing of what the server did. */
let leaving = false;
window.addEventListener("pagehide", () => {
  leaving = true;
  for (const [box, queue] of queues) withdraw(box, queue, queue[0]?.started ? 1 : 0, stopped);
});
window.addEventListener("pageshow", () => (leaving = false));

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function notify() {
  for (const listener of listeners) listener();
}

function list(pane: string): Sent[] {
  let kept = lists.get(pane);
  if (!kept) {
    const stored = readPref<Sent[]>(`sent.${pane}`, NONE);
    if (!Array.isArray(stored) || !stored.length) return NONE;
    lists.set(pane, (kept = stored));
  }
  return kept;
}

const isPending = (box: string) => box.split(".")[1] === "pending";
// A message beginning with an attachment path is not a slash command.
const keepAfterReset = (entry: Sent) => !entry.posted || !/^\/[\w-]+(?:\s|$)/.test(entry.text);

function keep(pane: string, next: Sent[]) {
  if (next.length) lists.set(pane, next);
  else lists.delete(pane);
  // A pending box is never opened twice. A reload can recover an interrupted POST
  // as text only, with an explicit warning that it may have reached the server.
  if (isPending(pane)) {
    saveDraft(`${pane}.unconfirmed`, next.find((entry) => !entry.posted)?.text ?? "");
  } else if (next.length) writePref(`sent.${pane}`, next);
  else removePref(`sent.${pane}`);
  notify();
}

/** Keep undelivered text if storage failed. A detached list backed by storage can be read again. */
function release(pane: string) {
  if (boxes.has(pane) || queues.has(pane)) return;
  errors.delete(pane);
  if (isPending(pane)) {
    lists.delete(pane);
    for (const [key, owner] of pendingPosts) {
      if (owner === pane) {
        pendingPosts.delete(key);
        notify();
      }
    }
    return;
  }
  const entries = lists.get(pane);
  if (!entries) return;
  const remaining = entries.filter(keepAfterReset);
  if (remaining.length !== entries.length) keep(pane, remaining);
  if (JSON.stringify(readPref(`sent.${pane}`, [])) === JSON.stringify(remaining)) lists.delete(pane);
}

function say(pane: string, error: string) {
  errors.set(pane, error);
  notify();
}

/** Puts text back into the message box, in front of what was typed since. */
function giveBack(pane: string, texts: string[]) {
  const text = texts.join("\n");
  const open = boxes.get(pane);
  if (open?.size) for (const box of open) box(text);
  else {
    const draft = draftText(pane);
    saveDraft(pane, draft ? `${text}\n${draft}` : text);
    returned++;
    notify();
  }
}

interface Destination {
  pane: string;
  target: Target;
  signal?: AbortSignal;
  /** Recheck the transcript boundary when a queued request actually starts. */
  lastItem?: { readonly current: string | null };
}

const stopped = "현재 대화를 확인할 수 없어 대기 중인 글을 보내지 않았습니다.";

/** A missing message also invalidates the ones waiting behind it. Return them in order,
 * even if a request ahead of them has not received a response yet. */
function withdraw(box: string, queue: Job[], from: number, reason: string) {
  if (from < 0) return;
  const back = queue.splice(from);
  if (!back.length) return;
  for (const job of back) job.unlisten?.();
  const gone = new Set(back.map(({ entry }) => entry.id));
  keep(box, list(box).filter((entry) => !gone.has(entry.id)));
  giveBack(box, back.map(({ entry }) => entry.text));
  say(box, reason);
}

async function drain(box: string, queue: Job[], pending: string | null) {
  let accepted = false;
  while (queue.length) {
    const { entry, destination, unlisten } = queue[0];
    unlisten?.();
    if (leaving || destination?.signal?.aborted || document.visibilityState !== "visible") {
      withdraw(box, queue, 0, stopped);
      break;
    }
    queue[0].started = true;
    const after = destination?.lastItem ? destination.lastItem.current : entry.after;
    try {
      // Once posted, only the server can say whether the request was taken.
      await api.post(`/api/panes/${idPath(destination?.pane ?? box)}/message`, { text: entry.text, ...destination?.target });
      accepted = true;
      queue.shift();
      keep(box, list(box).map((item) => item.id === entry.id ? { ...item, after, posted: true } : item));
    } catch (e) {
      // WebKit can break a request just before pagehide. Keep an uncertain POST for
      // manual recovery, but return anything we know never left the page.
      if (e instanceof ApiError && e.status === 0) {
        await new Promise((done) => setTimeout(done, 1000));
        if (leaving) queue.shift();
      }
      withdraw(box, queue, 0, e instanceof ApiError ? e.message : String(e));
    }
  }
  queues.delete(box);
  if (pending && !accepted) {
    pendingPosts.delete(pending);
    notify();
  }
  release(box);
}

/** False leaves the submitted text in the editor. Never enqueue a second pending request. */
function send(box: string, text: string, after: string | null, destination?: Destination): boolean {
  const pending = destination && pendingCodex(destination.target) ? `${destination.pane}.${destination.target.session_id}` : null;
  const signal = destination?.signal;
  if (leaving || signal?.aborted || document.visibilityState !== "visible") return false;
  if (pending) {
    if (pendingPosts.has(pending) || list(box).length) return false;
    pendingPosts.set(pending, box);
  }
  const id = `sent:${Date.now().toString(36)}:${++count}`;
  const entry: Sent = { id, text, after, skip: [], posted: false };
  const job: Job = { entry, destination };
  const queue = queues.get(box) ?? [];
  if (!queues.has(box)) {
    queues.set(box, queue);
    queueMicrotask(() => void drain(box, queue, pending));
  }
  queue.push(job);
  if (signal) {
    const cancel = () => withdraw(box, queue, queue.indexOf(job), stopped);
    signal.addEventListener("abort", cancel);
    job.unlisten = () => signal.removeEventListener("abort", cancel);
  }
  errors.delete(box);
  keep(box, [...list(box), entry]);
  return true;
}

/** The transcript has these now. */
function taken(pane: string, claimed: Map<string, string>) {
  const gone = new Set(claimed.values());
  if (!list(pane).some((entry) => gone.has(entry.id))) return;
  keep(
    pane,
    list(pane)
      .filter((entry) => !gone.has(entry.id))
      .map((entry) => ({ ...entry, skip: [...entry.skip, ...claimed.keys()] })),
  );
}

/** Ends the wait for what has not shown. What the server took is dropped; what a page that went
 *  away may or may not have sent goes back into the box. */
function expire(pane: string) {
  const onTheWay = new Set(queues.get(pane)?.map(({ entry }) => entry.id));
  const over = list(pane).filter((entry) => !onTheWay.has(entry.id));
  if (!over.length) return;
  keep(pane, list(pane).filter((entry) => onTheWay.has(entry.id)));
  const unknown = over.filter((entry) => !entry.posted);
  if (!unknown.length) return;
  giveBack(pane, unknown.map((entry) => entry.text));
  say(pane, strings.chat.unconfirmed);
}

/** Too far back to be looked for: what the server took is no longer shown as on its way. */
function forget(pane: string, old: Sent[]) {
  const gone = new Set(old.filter((entry) => entry.posted).map((entry) => entry.id));
  if (gone.size) keep(pane, list(pane).filter((entry) => !gone.has(entry.id)));
}

/** A command such as /clear starts another session, whose transcript does not have it. */
function dropCommands(pane: string) {
  keep(pane, list(pane).filter(keepAfterReset));
}

export const outbox = {
  list,
  send,
  taken,
  expire,
  forget,
  dropCommands,
  giveBack,
  error: (pane: string) => errors.get(pane) ?? "",
  /** A message box of the pane, to take back what could not be sent. Returns the undo. */
  onBack(pane: string, box: (text: string) => void) {
    const open = boxes.get(pane) ?? new Set();
    boxes.set(pane, open.add(box));
    return () => {
      open.delete(box);
      if (!open.size) boxes.delete(pane);
      release(pane);
    };
  },
};

export const useSent = (pane: string) => useSyncExternalStore(subscribe, () => list(pane));
export const useSendError = (pane: string) => useSyncExternalStore(subscribe, () => errors.get(pane) ?? "");
export const useReturned = () => useSyncExternalStore(subscribe, () => returned);
export const usePendingPost = (pane: string, process?: string) =>
  useSyncExternalStore(subscribe, () => pendingPosts.get(`${pane}.pending-${process}`));
