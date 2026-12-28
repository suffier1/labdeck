import type { Agent } from "../api";
import { readPref, writePref } from "../prefs";

/** A queued request always keeps the agent it was addressed to, even if tmux reuses the pane. */
export type Target = Pick<Agent, "kind" | "session_id">;

// The CLI reuses pending-<process> after every /new. Each visit needs its own
// local mailbox, including while a send or an attachment is still in flight.
interface Slot {
  number: number;
  process?: string;
}

const unsaved = new Map<string, Slot>();
const slot = (pane: string) => unsaved.get(pane) ?? readPref<Slot | null>(`pending.${pane}`, null) ?? { number: 0 };
const pendingBox = (pane: string, slot: Slot) => `${pane}.pending.${slot.process}.${slot.number}`;
const start = (slot: Slot, process: string) => slot.process === process ? slot : { process, number: slot.number + 1 };

function saveSlot(pane: string, next: Slot) {
  const key = `pending.${pane}`;
  writePref(key, next);
  const saved = readPref<Slot | null>(key, null);
  if (saved?.number === next.number && saved.process === next.process) unsaved.delete(pane);
  else unsaved.set(pane, next);
}

export function mailbox(pane: string, target: Target, processId?: string, previous?: string): string {
  const { kind, session_id: id } = target;
  const direct = `${pane}.${kind}.${id ?? ""}`;
  if (kind !== "codex" || !processId || !id) return direct;
  const current = slot(pane);
  if (id === `pending-${processId}`) return pendingBox(pane, start(current, processId));
  if (id.startsWith("pending-")) return direct;

  // Even if empty, a resumed thread keeps its own mailbox. Never import an
  // unassigned legacy box or a pane-only draft.
  const saved = readPref<Slot | "direct" | null>(`mailbox.${direct}`, null);
  if (saved) return saved === "direct" ? direct : pendingBox(pane, saved);
  if (["draft", "sent", "answer"].some((key) => readPref(`${key}.${direct}`, null) !== null)) return direct;
  const first = readPref<{ process: string; id?: string } | null>(`first.${pane}`, null);
  if (first?.process === processId && first.id === id) return `${pane}.first.${processId}`;

  // Only a transition observed in this view can assign a pending box. A saved
  // process id alone cannot tell which thread was opened while we were away.
  return current.process === processId && previous === pendingBox(pane, current) ? previous : direct;
}

/** Commit after render. Only a still-pending box may be assigned on the next transition. */
export function rememberMailbox(pane: string, target: Target, processId: string | undefined, box: string) {
  const current = slot(pane);
  const { kind, session_id: id } = target;
  if (kind === "codex" && processId && id === `pending-${processId}`) {
    if (current.process !== processId) saveSlot(pane, start(current, processId));
    return box;
  }
  if (current.process) saveSlot(pane, { number: current.number });
  if (kind !== "codex" || !processId || !id || id.startsWith("pending-") || box === `${pane}.first.${processId}`) return;
  const address = `mailbox.${pane}.codex.${id}`;
  if (readPref(address, null) !== null) return;
  const assigned = current.process === processId && box === pendingBox(pane, current);
  writePref(address, assigned ? current : "direct");
}
