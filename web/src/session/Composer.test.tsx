import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../api";
import { Composer } from "./Composer";

vi.mock("../shell/useWide", () => ({ useWide: () => false }));

const box = () => screen.getByLabelText("메시지") as HTMLTextAreaElement;
const composer = <Composer pane="%1" mailbox="%1" target={{ kind: "claude" }} state="done" onSend={() => {}} onOpenTerminal={() => {}} />;

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const scoped = (kind: "claude" | "codex", onSend = vi.fn()) => (
  <Composer pane="%1" mailbox={`%1.${kind}.one`} target={{ kind, session_id: "one" }} state="done" onSend={onSend} onOpenTerminal={() => {}} />
);

test("a pane-only Claude draft requires confirmation and restores only text, never old sends", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ mode: null });
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  const send = vi.fn();
  localStorage.setItem("labdeck.draft.%1", JSON.stringify("이전 글"));
  localStorage.setItem("labdeck.sent.%1", "[]");
  await act(async () => { render(scoped("claude", send)); });
  expect(box()).toHaveValue("");
  expect(confirm).not.toHaveBeenCalled();
  const restore = screen.getByRole("button", { name: "이전 Claude 초안 불러오기" });
  fireEvent.click(restore);
  expect(box()).toHaveValue("");
  expect(localStorage.getItem("labdeck.draft.%1")).toBe(JSON.stringify("이전 글"));
  fireEvent.click(restore);
  expect(box()).toHaveValue("이전 글");
  expect(send).not.toHaveBeenCalled();
  expect(localStorage.getItem("labdeck.draft.%1.claude.one")).toBe(JSON.stringify("이전 글"));
  expect(localStorage.getItem("labdeck.draft.%1")).toBeNull();
  expect(localStorage.getItem("labdeck.sent.%1")).toBe("[]");
  expect(localStorage.getItem("labdeck.sent.%1.claude.one")).toBeNull();
});

test("a pane-only draft is not offered to Codex or over an existing Claude draft", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ mode: null });
  localStorage.setItem("labdeck.draft.%1", JSON.stringify("이전 글"));
  localStorage.setItem("labdeck.draft.%1.claude.one", JSON.stringify("현재 글"));
  const codex = render(scoped("codex"));
  expect(box()).toHaveValue("");
  expect(screen.queryByText(/이전 Claude 초안/)).toBeNull();
  codex.unmount();
  await act(async () => { render(scoped("claude")); });
  expect(box()).toHaveValue("현재 글");
  expect(screen.queryByText(/이전 Claude 초안/)).toBeNull();
  expect(localStorage.getItem("labdeck.draft.%1")).toBe(JSON.stringify("이전 글"));
});

test("failed local storage cannot erase the only copy of a confirmed Claude draft", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ mode: null });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  localStorage.setItem("labdeck.draft.%1", JSON.stringify("이전 글"));
  await act(async () => { render(scoped("claude")); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  fireEvent.click(screen.getByRole("button", { name: "이전 Claude 초안 불러오기" }));
  expect(box()).toHaveValue("이전 글");
  expect(localStorage.getItem("labdeck.draft.%1")).toBe(JSON.stringify("이전 글"));
});

test("commands are suggested once the server is reached again", async () => {
  let up = false;
  vi.spyOn(api, "get").mockImplementation((path) => {
    if (!path.endsWith("/commands")) return Promise.resolve({ mode: null }) as never;
    return (up ? Promise.resolve([{ name: "compact", description: "", source: "" }]) : Promise.reject(new Error("offline"))) as never;
  });
  render(composer);
  const type = (value: string) => act(async () => void fireEvent.change(box(), { target: { value } }));
  await type("/c");
  expect(screen.queryByRole("option")).toBeNull();
  up = true;
  await type("/co");
  expect(screen.getByRole("option").textContent).toContain("/compact");
});

test("a file still being stored when the conversation is left is in the message on coming back", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ mode: null });
  let stored = (_: Response) => {};
  vi.stubGlobal("fetch", () => new Promise<Response>((done) => (stored = done)));
  const first = render(composer);
  fireEvent.change(box(), { target: { value: "보세요" } });
  await act(async () => void fireEvent.change(document.querySelector("input[type=file]")!, { target: { files: [new File(["x"], "a.png")] } }));
  first.unmount();
  render(composer);
  fireEvent.change(box(), { target: { value: "보세요, 급합니다" } });
  await act(async () => stored(new Response(JSON.stringify({ path: "/home/me/a.png" }))));
  expect(box().value).toContain("/home/me/a.png");
  expect(box().value).toContain("보세요, 급합니다");
  expect(localStorage.getItem("labdeck.draft.%1")).toBe(JSON.stringify(box().value));
});
