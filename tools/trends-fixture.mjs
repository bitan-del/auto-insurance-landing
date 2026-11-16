/* Trending ads — run in CI. Two scans a week apart go in through the admin import (what the Send to Ferum
   bookmark copies); checks the login guard, US-only, the four sort orders, the tags and the bookmark link. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

test("trending ads: ingest, rankings, tags, auth", { timeout: 90000 }, async () => {
  const scratch = path.resolve(root, "..", "attribution-tests");
  fs.mkdirSync(scratch, { recursive: true });
  const data = fs.mkdtempSync(path.join(scratch, "trends-"));
  const port = 8947, base = "http://127.0.0.1:" + port, key = "trends-fixture-only";
  const server = spawn(process.execPath, ["src/server/server.js"], {
    cwd: root, windowsHide: true,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, ADMIN_USER: "admin", ADMIN_PASS: key, APP_URL: base,
      META_CAPI_TOKEN: "", LITESTREAM_BUCKET: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = ""; server.stdout.on("data", (b) => { log += b; }); server.stderr.on("data", (b) => { log += b; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const admin = { "X-Admin-Key": key };
  try {
    for (let i = 0; i < 150; i++) {
      if (server.exitCode !== null) throw new Error("server exited: " + log.slice(-1500));
      try { if ((await fetch(base + "/admin/login")).status === 200) break; } catch {}
      await sleep(100);
    }
    const N = (id) => String(1000000000 + id.charCodeAt(0));          // Ad Library IDs are numbers
    const ad = (id, extra = {}) => ({ id: N(id), advertiser: "Brand " + id, start: "1 Sep 2026", dup: 1, media: "image", cta: "Get Quote", copy: ["Compare rates in minutes"], ...extra });
    const ingest = (at, ads, extra = {}, h = { "X-Admin-Key": key }) => fetch(base + "/api/admin/trends/import", { method: "POST",
      headers: { "Content-Type": "application/json", ...h }, body: JSON.stringify({ v: 1, query: "auto insurance", country: "US", at, ads, ...extra }) });
    assert.equal((await ingest("2026-11-01T06:00:00Z", [ad("A")], {}, {})).status, 401, "admin login required");
    assert.equal((await (await ingest("2026-11-01T06:00:00Z", [ad("A")], { country: "GB" })).json()).ok, false, "US only");
    assert.equal((await (await ingest("2026-11-01T06:00:00Z", [ad("A")], { query: "pizza" })).json()).ok, false, "unknown search needs a category");
    // week 1: A leads, C is near the bottom
    const w1 = ["A", "B", "D", "E", "F", "G", "H", "I", "J", "C"].map((id, i) => ({ ...ad(id), rank: i + 1 }));
    assert.equal((await (await ingest("2026-11-01T06:00:00Z", w1)).json()).ok, true);
    // week 2: C jumps to #2 as a scaled video; K is new at #3
    const w2 = ["A", "C", "K", "B", "D", "E", "F", "G", "H", "I"].map((id, i) => ({ ...ad(id, id === "C" ? { media: "video", dup: 4, start: "1 Nov 2026" } : {}), rank: i + 1 }));
    assert.equal((await (await ingest("2026-11-08T06:00:00Z", w2)).json()).ok, true);

    const get = async (q) => (await fetch(base + "/api/admin/trends?cat=auto-insurance" + q, { headers: admin })).json();
    let d = await get("&sort=impressions");
    assert.equal(d.latest.n, 10); assert.equal(d.history.days, 2);
    const L = (a) => String.fromCharCode(Number(a.id) - 1000000000);
    assert.deepEqual(d.ads.slice(0, 3).map(L), ["A", "C", "K"]);
    d = await get("&sort=rising");
    assert.equal(L(d.ads[0]), "C", "#10 -> #2 is the biggest climb");
    assert.ok(d.ads.some((a) => L(a) === "K"), "a new entrant in the top 40% rises from zero");
    assert.ok(d.ads.some((a) => L(a) === "C" && a.tags.includes("Rising") && a.tags.includes("Scaled")));
    assert.ok(!d.ads.some((a) => L(a) === "B"), "ads outside the top 40% never count as rising");
    d = await get("&media=video");
    assert.deepEqual(d.ads.map(L), ["C"]);
    d = await get("");
    assert.ok(d.ads.find((a) => L(a) === "A").tags.includes("Long-running"), "live since 1 Sep");
    assert.ok(d.strategy && d.strategy.ctas[0][0] === "Get Quote");
    assert.ok(/^javascript:/.test(d.bookmarklet) && d.categories[0].url.includes("ads/library"), "bookmark + Ad Library links");
    assert.equal((await fetch(base + "/api/admin/trends")).status, 401);
    const page = await fetch(base + "/admin/trends", { redirect: "manual" });
    assert.equal(page.status, 302);
  } finally { server.kill(); }
});
