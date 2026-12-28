import type { Agent } from "../api";
import { readPref, removePref, writePref } from "../prefs";

/** A queued request always keeps the agent it was addressed to, even if tmux reuses the pane. */
export type Target = Pick<Agent, "kind" | "session_id">;

export const pendingCodex = (target: Target): target is Target & { kind: "codex"; session_id: string } =>
  target.kind === "codex" && !!target.session_id?.startsWith("pending-");

/** A pending id identifies a process, never a thread. Even an observed transition could be /resume.
 * Use a fresh local address on every visit, including after a gap in visibility or connection. */
export function mailbox(pane: string, target: Target): string {
  if (!pendingCodex(target)) return `${pane}.${target.kind}.${target.session_id ?? ""}`;
  const process = target.session_id.slice("pending-".length);
  const nonce = crypto.getRandomValues(new Uint32Array(2)).join("-");
  return `${pane}.pending.${process}.${Date.now()}-${nonce}`;
}

// Keep only writes that storage could not accept. In particular, a reply to a request
// that outlives its composer must still have somewhere to return the text.
const unsaved = new Map<string, string>();

export function draftText(box: string): string {
  const text = unsaved.get(box) ?? readPref<unknown>(`draft.${box}`, "");
  return typeof text === "string" ? text : "";
}

export function saveDraft(box: string, text: string): boolean {
  const key = `draft.${box}`;
  if (text) writePref(key, text);
  else removePref(key);
  const saved = readPref(key, "") === text;
  if (saved) unsaved.delete(box);
  else unsaved.set(box, text);
  return saved;
}

/** Only offer text for explicit recovery on the same pane and process. Older pending
 * addresses are candidates too. A saved mailbox mapping cannot prove their ownership. */
export function previousDrafts(pane: string, process: string, current: string): string[] {
  const prefix = `${pane}.pending.${process}.`;
  const candidates = new Set([`${pane}.first.${process}`, `${pane}.codex.pending-${process}`]);
  for (const box of unsaved.keys()) if (box.startsWith(prefix)) candidates.add(box);
  try {
    const key = "labdeck.draft.";
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i);
      if (name?.startsWith(key + prefix)) candidates.add(name.slice(key.length));
    }
  } catch {
    // Storage may be unavailable in a private window.
  }
  return [...candidates].filter((box) => box !== current && draftText(box).trim()).sort().reverse();
}
