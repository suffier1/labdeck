import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, keyHeader } from "./fixtures";

test("read 96 small PDF ranges with at most 12 in flight", async ({ lab, page }) => {
  await lab.signIn(page);
  await page.goto(lab.url + "/api/health");
  const headers = { ...await keyHeader(page), Range:"bytes=2093056-2097151" };
  const pdf = join(lab.home,"sample.pdf");
  const data = Buffer.alloc(2 * 1024 * 1024, 42);
  data.write("%PDF-1.7");
  writeFileSync(pdf, data);
  const url = lab.url + "/api/files/content?path=" + encodeURIComponent(pdf);
  const field = (file:string, label:string) => {
    const row = readFileSync("/proc/" + lab.serverPid() + "/" + file, "utf8").split("\n").find(line => line.startsWith(label + ":"));
    return Number(row!.trim().split(/\s+/)[1]);
  };
  const call = async () => {
    const response = await page.request.get(url, {headers});
    expect(response.status()).toEqual(206);
    const body = await response.body();
    expect(body.length).toBe(4096);
    expect(body.equals(data.subarray(data.length - 4096))).toBe(true);
    await response.dispose();
  };
  const read = field("io","rchar"), base = field("status","VmRSS");
  const start = performance.now();
  for (let i = 0; i < 8; i++) await Promise.all(Array.from({length:12}, () => call()));
  console.log("RANGES", JSON.stringify({elapsed: Math.round(performance.now()-start),read:field("io","rchar")-read, baseKiB:base,peakKiB:field("status","VmHWM"),endKiB:field("status","VmRSS")}));
});
