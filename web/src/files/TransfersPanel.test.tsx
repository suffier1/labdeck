import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import Files from "./Files";
import { uploadOne } from "./transfers";

const uploads: FakeXHR[] = [];
class FakeXHR {
  status = 0;
  name = "";
  upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
  onload: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open() {}
  setRequestHeader() {}
  send(file: File) {
    this.name = file.name;
    uploads.push(this);
  }
  abort() { this.onabort?.(); }
  progress(loaded: number) {
    this.upload.onprogress?.(new ProgressEvent("progress", { loaded, total: 10, lengthComputable: true }));
  }
  finish(status = 201) {
    this.status = status;
    this.onload?.();
  }
}

afterEach(() => {
  uploads.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("coalesces upload progress bursts but immediately reports the last byte", async () => {
  vi.stubGlobal("XMLHttpRequest", FakeXHR);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const progress: number[] = [];
  const request = uploadOne("/work/a", new File(["0123456789"], "a"), { overwrite: false, mkdirs: false }, (n) => progress.push(n));
  for (let loaded = 1; loaded <= 10; loaded++) {
    now += 20;
    uploads[0].progress(loaded);
  }
  expect(progress).toEqual([7, 10]);
  request.abort();
  expect((await request.promise).aborted).toBe(true);
});

it("queues separate drops and sends a cancelled queued file exactly once when retried", async () => {
  vi.stubGlobal("XMLHttpRequest", FakeXHR);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("min-width"), media: query, addEventListener() {}, removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/files/watch")) return new Response(new ReadableStream());
    if (url.startsWith("/api/files/list")) return Response.json({
      path: "/work", parent: "/", home: "/home/u", truncated: false, free_bytes: 10, total_bytes: 20, version: "1",
      entries: [{ name: "ready.txt", kind: "file", size: 1, modified: 1, mode: 0o644, symlink: false, broken: false, hidden: false }],
    });
    return Response.json({ items: [] });
  });
  render(
    <MemoryRouter initialEntries={["/files?path=%2Fwork"]}>
      <Routes><Route path="/files" element={<Files />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByText("ready.txt");
  const add = (...names: string[]) => fireEvent.change(screen.getByLabelText("파일 올리기"), {
    target: { files: names.map((name) => new File(["0123456789"], name)) },
  });
  add("a.txt", "b.txt");
  await screen.findByRole("progressbar", { name: "a.txt" });
  fireEvent.click(screen.getByRole("button", { name: "취소 · b.txt" }));
  add("c.txt");
  fireEvent.click(screen.getByRole("button", { name: "재시도 · b.txt" }));
  await act(async () => uploads[0].progress(10));
  expect(screen.getByText("저장 중…")).toBeInTheDocument();
  expect(uploads.map((u) => u.name)).toEqual(["a.txt"]);
  await act(async () => uploads[0].finish());
  await screen.findByRole("progressbar", { name: "c.txt" });
  await act(async () => uploads[1].finish());
  await screen.findByRole("progressbar", { name: "b.txt" });
  await act(async () => uploads[2].finish());
  expect(await screen.findByText("완료 3/3")).toBeInTheDocument();
  expect(uploads.map((u) => u.name)).toEqual(["a.txt", "c.txt", "b.txt"]);
  expect(screen.queryByRole("progressbar")).toBeNull();
});
