import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { api, type Conversation as Page } from "../api";
import { Seen } from "../shell/seen";
import Conversation from "./Conversation";

let connected = true;
const unwatch = vi.fn();
const unlisten = vi.fn();
const client = { watch: vi.fn(() => unwatch), onConversation: vi.fn(() => unlisten) };
vi.mock("../events-context", () => ({ useEvents: () => ({ connected }), useEventsClient: () => client }));
vi.mock("../shell/useWide", () => ({ useWide: () => true }));

const props = { pane: "%34", kind: "codex", processId: "80", state: "done", background: 0, onOpenTerminal: vi.fn() } as const;
const chat = (sessionId = "one", seen = true) => (
  <Seen.Provider value={seen}><Conversation {...props} sessionId={sessionId} /></Seen.Provider>
);
const page: Page = { available: true, state: "done", items: [{ id: "u", ts: null, kind: "user", text: "first" }], before: 50 };

afterEach(() => {
  connected = true;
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

test("each /new gets a fresh draft that follows only its own rollout on the same process", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ ...page, items: [], before: null });
  const view = render(chat("pending-80"));
  const show = async (id: string) => act(async () => view.rerender(chat(id)));
  const box = () => screen.getByRole("textbox");
  for (const id of ["one", "two", "three"]) {
    await show("pending-80");
    expect(box()).toHaveValue("");
    fireEvent.change(box(), { target: { value: `draft ${id}` } });
    await show(id);
    expect(box()).toHaveValue(`draft ${id}`);
  }
  await show("one");
  expect(box()).toHaveValue("draft one");
  await show("two");
  expect(box()).toHaveValue("draft two");
});

test("a queued send cannot reach the next /new that reused the same pending id", async () => {
  vi.spyOn(api, "get").mockImplementation(async (url) => ({
    ...page, items: url.endsWith("pending-80") ? [] : page.items, before: null,
  }));
  let finish!: () => void;
  const post = vi.spyOn(api, "post").mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue(undefined);
  const view = render(chat("pending-80"));
  const send = (text: string) => {
    fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "보내기" }));
  };
  await act(async () => { send("first"); });
  send("queued");
  await act(async () => view.rerender(chat("one")));
  await act(async () => view.rerender(chat("pending-80")));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "other" } });
  await act(async () => finish());
  expect(post).toHaveBeenCalledExactlyOnceWith("/api/panes/%2534/message", { kind: "codex", session_id: "pending-80", text: "first" });
  expect(screen.getByRole("textbox")).toHaveValue("other");
  await act(async () => view.rerender(chat("one")));
  expect(screen.getByRole("textbox")).toHaveValue("queued");
});

test("a disconnected pending prompt gives the text back without posting to a reusable id", async () => {
  connected = false;
  const post = vi.spyOn(api, "post").mockResolvedValue(undefined);
  render(<Conversation {...props} pane="%35" sessionId="pending-80" />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "offline" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "보내기" })); });
  expect(post).not.toHaveBeenCalled();
  expect(screen.getByRole("textbox")).toHaveValue("offline");
});

test("a pending draft survives its rollout in memory when storage cannot be written", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ ...page, items: [], before: null });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  const view = render(chat("pending-80"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "local only" } });
  await act(async () => view.rerender(chat("one")));
  expect(screen.getByRole("textbox")).toHaveValue("local only");
  await act(async () => view.rerender(chat("pending-80")));
  expect(screen.getByRole("textbox")).toHaveValue("");
});
