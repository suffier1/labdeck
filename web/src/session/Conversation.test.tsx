import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { api, type Conversation as Page } from "../api";
import type { ConversationListener } from "../events";
import { Seen } from "../shell/seen";
import Conversation from "./Conversation";

let connected = true;
let socket = new AbortController();
let listed = true;
const unwatch = vi.fn();
const unlisten = vi.fn();
const client = { watch: vi.fn(() => unwatch), onConversation: vi.fn((_pane: string, _listener: ConversationListener) => unlisten) };
vi.mock("../events-context", () => ({ useEvents: () => ({ connected, snapshotSignal: listed ? socket.signal : null }), useEventsClient: () => client }));
vi.mock("../shell/useWide", () => ({ useWide: () => true }));

const props = { pane: "%34", kind: "codex", processId: "80", state: "done", background: 0, onOpenTerminal: vi.fn() } as const;
const chat = (sessionId = "one", seen = true) => (
  <Seen.Provider value={seen}><Conversation {...props} sessionId={sessionId} /></Seen.Provider>
);
const page: Page = { available: true, state: "done", items: [{ id: "u", ts: null, kind: "user", text: "first" }], before: 50 };

afterEach(() => {
  connected = true;
  listed = true;
  socket = new AbortController();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
});

test("hidden chats release the watch slot and read the latest page again when shown", async () => {
  const get = vi.spyOn(api, "get").mockResolvedValue(page);
  const view = render(chat("one", false));
  expect(client.watch).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  await act(async () => view.rerender(chat()));
  expect(client.watch).toHaveBeenCalledWith("%34");
  expect(get).toHaveBeenCalledWith("/api/panes/%2534/conversation?session_id=one");
  view.rerender(chat("one", false));
  expect(unwatch).toHaveBeenCalledOnce();
  expect(unlisten).toHaveBeenCalledOnce();
  await act(async () => view.rerender(chat()));
  expect(client.watch).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenCalledTimes(2);

  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  fireEvent(document, new Event("visibilitychange"));
  expect(unwatch).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue("visible");
  await act(async () => { fireEvent(document, new Event("visibilitychange")); });
  expect(client.watch).toHaveBeenCalledTimes(3);
  expect(get).toHaveBeenCalledTimes(3);
});

test("a page interrupted by reconnect can be fetched again even when the latest pages overlap", async () => {
  let finish!: (value: Page) => void;
  const interrupted = new Promise<Page>((resolve) => { finish = resolve; });
  const get = vi.spyOn(api, "get")
    .mockResolvedValueOnce(page)
    .mockReturnValueOnce(interrupted)
    .mockResolvedValueOnce(page)
    .mockResolvedValue({ ...page, items: [], before: null });
  const view = render(chat());
  await act(async () => {});
  const list = screen.getByTestId("conversation-list");
  Object.defineProperty(list, "clientHeight", { value: 100 });
  fireEvent.scroll(list);
  const older = "/api/panes/%2534/conversation?before=50&session_id=one";
  expect(get).toHaveBeenLastCalledWith(older);
  connected = false;
  view.rerender(chat());
  await act(async () => finish({ ...page, before: null }));
  fireEvent.scroll(list);
  expect(get).toHaveBeenCalledTimes(2);
  connected = true;
  await act(async () => view.rerender(chat()));
  fireEvent.scroll(list);
  const latest = "/api/panes/%2534/conversation?session_id=one";
  expect(get.mock.calls.map(([url]) => url)).toEqual([latest, older, latest, older]);
});

const box = () => screen.getByRole("textbox");
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const button = () => screen.getByRole("button", { name: "보내기" });
const restore = () => screen.getByRole("button", { name: "이전 Codex 초안 불러오기" });
const empty = { ...page, items: [], before: null };
const send = (value: string) => {
  type(value);
  fireEvent.click(button());
};

test("an empty latest page does not let an older identical message take a new send", async () => {
  let finish!: (page: Page) => void;
  const get = vi.spyOn(api, "get").mockResolvedValueOnce({ ...empty, before: 50 })
    .mockReturnValueOnce(new Promise<Page>((done) => { finish = done; }));
  const post = vi.spyOn(api, "post").mockResolvedValue(undefined);
  render(chat());
  await act(async () => {});
  expect(get).toHaveBeenLastCalledWith("/api/panes/%2534/conversation?before=50&session_id=one");
  send("first");
  expect(button()).toBeDisabled();
  expect(post).not.toHaveBeenCalled();
  await act(async () => finish({ ...page, before: null }));
  await act(async () => { fireEvent.click(button()); });
  const key = "labdeck.sent.%34.codex.one";
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject([{ after: "u", text: "first", posted: true }]);
  const [, receive] = client.onConversation.mock.calls[0];
  await act(async () => receive([{ id: "u2", kind: "user", text: "first", ts: null }], false, "one"));
  expect(localStorage.getItem(key)).toBeNull();
  expect(post).toHaveBeenCalledOnce();
});

test("an echo received before the queue advances is already part of its boundary, even before React paints", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ ...page, before: null });
  let finish!: () => void;
  const post = vi.spyOn(api, "post").mockReturnValueOnce(new Promise<void>((done) => { finish = done; })).mockResolvedValue(undefined);
  render(chat());
  await act(async () => {});
  await act(async () => { send("first request"); });
  send("same");
  const [, receive] = client.onConversation.mock.calls[0];
  await act(async () => {
    receive([{ id: "u1", kind: "user", text: "same", ts: null }], false, "one");
    finish();
  });
  expect(post).toHaveBeenCalledTimes(2);
  expect(JSON.parse(localStorage.getItem("labdeck.sent.%34.codex.one")!)).toMatchObject([
    { text: "first request", after: "u", posted: true },
    { text: "same", after: "u1", posted: true },
  ]);
});

test("a pending draft never follows /resume or /new without confirmation, even on the same process", async () => {
  vi.spyOn(api, "get").mockResolvedValue(empty);
  const post = vi.spyOn(api, "post").mockResolvedValue(undefined);
  vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
  const view = render(chat("pending-80"));
  const show = async (id: string) => act(async () => view.rerender(chat(id)));
  for (const id of ["one", "two", "three"]) {
    await show("pending-80");
    expect(box()).toHaveValue("");
    type(`draft ${id}`);
    await show(id);
    expect(box()).toHaveValue("");
    if (id === "one") {
      fireEvent.click(restore());
      expect(box()).toHaveValue("");
    }
    type("already typed");
    expect(screen.queryByText(/이전 Codex 초안/)).toBeNull();
    type("");
    fireEvent.click(restore());
    expect(box()).toHaveValue(`draft ${id}`);
  }
  await show("one");
  expect(box()).toHaveValue("draft one");
  await show("two");
  expect(box()).toHaveValue("draft two");
  expect(post).not.toHaveBeenCalled();
  expect(Object.keys(localStorage).sort()).toEqual(["one", "three", "two"].map((id) => `labdeck.draft.%34.codex.${id}`));
});

test("a reset can be a new visit even when the pending id did not change", async () => {
  const get = vi.spyOn(api, "get").mockResolvedValue(empty);
  const post = vi.spyOn(api, "post").mockResolvedValue(undefined);
  render(chat("pending-80"));
  await act(async () => {});
  type("previous");
  const [, receive] = client.onConversation.mock.calls[0];
  await act(async () => receive([], true, "pending-80"));
  expect(get).toHaveBeenCalledTimes(2);
  expect(box()).toHaveValue("");
  expect(restore()).toBeEnabled();
  expect(post).not.toHaveBeenCalled();
});

test("a pending id that does not belong to the displayed process cannot submit", async () => {
  vi.spyOn(api, "get").mockResolvedValue(empty);
  const post = vi.spyOn(api, "post").mockResolvedValue(undefined);
  render(chat("pending-81"));
  await act(async () => {});
  send("wrong process");
  fireEvent.keyDown(box(), { key: "Enter" });
  expect(button()).toBeDisabled();
  expect(box()).toHaveValue("wrong process");
  expect(post).not.toHaveBeenCalled();
});

test("a second pending send stays editable both during and after the first POST, even if /new went unseen", async () => {
  vi.spyOn(api, "get").mockResolvedValue(empty);
  let finish!: () => void;
  const post = vi.spyOn(api, "post").mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue(undefined);
  const view = render(chat("pending-80"));
  await act(async () => {});
  await act(async () => { send("first"); });
  type("second");
  expect(button()).toBeDisabled();
  fireEvent.keyDown(box(), { key: "Enter" });
  expect(box()).toHaveValue("second");
  await act(async () => finish());
  await act(async () => view.rerender(chat("pending-80")));
  expect(button()).toBeDisabled();
  fireEvent.click(button());
  fireEvent.keyDown(box(), { key: "Enter" });
  expect(box()).toHaveValue("second");
  await act(async () => view.rerender(chat("new-thread")));
  expect(box()).toHaveValue("");
  vi.spyOn(window, "confirm").mockReturnValue(true);
  fireEvent.click(restore());
  expect(box()).toHaveValue("second");
  expect(post).toHaveBeenCalledExactlyOnceWith("/api/panes/%2534/message", { kind: "codex", session_id: "pending-80", text: "first" });
  expect(Object.keys(localStorage)).toEqual(["labdeck.draft.%34.codex.new-thread"]);
});

test("a pending refusal returns the text before later edits and permits a manual retry", async () => {
  vi.spyOn(api, "get").mockResolvedValue(empty);
  let fail!: (e: Error) => void;
  const post = vi.spyOn(api, "post").mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; })).mockResolvedValue(undefined);
  render(chat("pending-80"));
  await act(async () => {});
  await act(async () => { send("first"); });
  type("later");
  await act(async () => fail(new Error("refused")));
  expect(box()).toHaveValue("first\nlater");
  expect(button()).toBeEnabled();
  expect(post).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(button()); });
  expect(post).toHaveBeenCalledTimes(2);
});

test("a late refusal after a hidden prompt is recoverable without touching a new draft", async () => {
  vi.spyOn(api, "get").mockResolvedValue(empty);
  let fail!: (e: Error) => void;
  const post = vi.spyOn(api, "post").mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
  const view = render(chat("pending-80"));
  await act(async () => {});
  await act(async () => { send("first"); });
  view.rerender(chat("pending-80", false));
  await act(async () => view.rerender(chat("pending-80")));
  expect(screen.queryByText(/이전 Codex 초안/)).toBeNull();
  type("other");
  expect(button()).toBeDisabled();
  await act(async () => fail(new Error("no")));
  expect(box()).toHaveValue("other");
  type("");
  vi.spyOn(window, "confirm").mockReturnValue(true);
  fireEvent.click(restore());
  expect(box()).toHaveValue("first");
  expect(post).toHaveBeenCalledTimes(1);
});

test("pending draft recovery survives a remount and a storage failure without a process-wide assignment", async () => {
  vi.spyOn(api, "get").mockResolvedValue(empty);
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  const view = render(chat("pending-80"));
  await act(async () => {});
  type("local only");
  view.unmount();
  const other = render(chat("pending-80"));
  await act(async () => {});
  expect(box()).toHaveValue("");
  expect(restore()).toBeEnabled();
  await act(async () => other.rerender(chat("quota-one")));
  expect(box()).toHaveValue("");
  storage.mockRestore();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  fireEvent.click(restore());
  expect(box()).toHaveValue("local only");
  await act(async () => other.rerender(chat("pending-80")));
  expect(box()).toHaveValue("");
  expect(screen.queryByText(/이전 Codex 초안/)).toBeNull();
});

test("late attachments return only to the original pending draft", async () => {
  vi.spyOn(api, "get").mockResolvedValue(empty);
  let complete!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => { complete = done; })));
  const view = render(chat("pending-80"));
  await act(async () => {});
  fireEvent.change(document.querySelector("input[type=file]")!, { target: { files: [new File(["x"], "sample.png")] } });
  await act(async () => view.rerender(chat("another")));
  expect(screen.queryByText(/이전 Codex 초안/)).toBeNull();
  await act(async () => complete(new Response(JSON.stringify({ path: "/uploads/sample.png" }))));
  expect(box()).toHaveValue("");
  vi.spyOn(window, "confirm").mockReturnValue(true);
  fireEvent.click(restore());
  expect(box()).toHaveValue("/uploads/sample.png");
});

test.each(["hide", "tab", "disconnect", "replace", "unmount"])("queued writes stop on %s and preserve the addressed thread", async (gap) => {
  vi.spyOn(api, "get").mockResolvedValue(page);
  let finish!: () => void;
  const post = vi.spyOn(api, "post").mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue(undefined);
  const view = render(chat());
  await act(async () => {});
  await act(async () => { send("first"); });
  send("queued");
  type("later");
  if (gap === "hide") view.rerender(chat("one", false));
  if (gap === "tab") {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
  }
  if (gap === "disconnect") act(() => socket.abort()); // even before React sees the disconnect
  if (gap === "replace") await act(async () => view.rerender(chat("two")));
  if (gap === "unmount") view.unmount();
  expect(localStorage.getItem("labdeck.draft.%34.codex.one")).toBe(JSON.stringify("queued\nlater"));
  await act(async () => finish());
  expect(post).toHaveBeenCalledExactlyOnceWith("/api/panes/%2534/message", { kind: "codex", session_id: "one", text: "first" });
  expect(localStorage.getItem("labdeck.draft.%34.codex.one")).toBe(JSON.stringify("queued\nlater"));
  if (gap === "replace") expect(box()).toHaveValue("");
});

test("the first read must succeed, and an explicit refresh never submits or replaces a real draft", async () => {
  vi.spyOn(api, "get")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ ...empty, available: false })
    .mockResolvedValueOnce(page);
  const post = vi.spyOn(api, "post").mockResolvedValue(undefined);
  render(chat());
  await act(async () => {});
  send("first");
  expect(button()).toBeDisabled();
  const retry = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: "대화 다시 확인" })); });
  await retry();
  expect(button()).toBeDisabled();
  await retry();
  expect(button()).toBeEnabled();
  expect(box()).toHaveValue("first");
  expect(post).not.toHaveBeenCalled();
});

test("reconnection requires a fresh snapshot and a successful read before the next send", async () => {
  let finish!: (page: Page) => void;
  const get = vi.spyOn(api, "get").mockResolvedValueOnce(page).mockReturnValueOnce(new Promise<Page>((done) => { finish = done; }));
  const post = vi.spyOn(api, "post").mockResolvedValue(undefined);
  const view = render(chat());
  await act(async () => {});
  type("draft");
  connected = false;
  listed = false;
  socket.abort();
  view.rerender(chat());
  expect(button()).toBeDisabled();
  socket = new AbortController();
  connected = true;
  view.rerender(chat());
  expect(button()).toBeDisabled();
  fireEvent.keyDown(box(), { key: "Enter" });
  expect(get).toHaveBeenCalledTimes(1);
  listed = true;
  view.rerender(chat());
  fireEvent.click(button());
  expect(box()).toHaveValue("draft");
  expect(post).not.toHaveBeenCalled();
  await act(async () => finish(page));
  expect(button()).toBeEnabled();
  await act(async () => { fireEvent.click(button()); });
  expect(post).toHaveBeenCalledOnce();
});

test("a disconnected pending draft is not reused after the first new snapshot", async () => {
  connected = false;
  listed = false;
  const get = vi.spyOn(api, "get").mockResolvedValue(empty);
  const post = vi.spyOn(api, "post").mockResolvedValue(undefined);
  const view = render(chat("pending-80"));
  send("offline");
  expect(box()).toHaveValue("offline");
  connected = true;
  view.rerender(chat("pending-80"));
  fireEvent.keyDown(box(), { key: "Enter" });
  expect(button()).toBeDisabled();
  expect(get).not.toHaveBeenCalled();
  listed = true;
  await act(async () => view.rerender(chat("pending-80")));
  expect(box()).toHaveValue("");
  expect(restore()).toBeEnabled();
  expect(post).not.toHaveBeenCalled();
});
