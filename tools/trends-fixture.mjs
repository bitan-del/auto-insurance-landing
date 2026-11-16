/* Trending ads — run in CI. Two scans a week apart go in through the scanner's ingest endpoint; checks the
   key guard, the four sort orders, the tags and the admin login. */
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
  const port = 8947, base = "http://127.0.0.1:" + port, key = "trends-fixture-only", skey = "scanner-fixture-key";
  const server = spawn(process.execPath, ["src/server/server.js"], {
    cwd: root, windowsHide: true,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, ADMIN_USER: "admin", ADMIN_PASS: key, APP_URL: base,
      SCANNER_KEY: skey, SCANNER_URL: "http://127.0.0.1:9", META_CAPI_TOKEN: "", LITESTREAM_BUCKET: "" },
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
    const ad = (id, extra = {}) => ({ id, advertiser: "Brand " + id, start: "1 Sep 2026", dup: 1, media: "image", cta: "Get Quote", copy: ["Compare rates in minutes"], ...extra });
    const ingest = (at, ads, k = skey) => fetch(base + "/api/internal/trends/ingest", { method: "POST",
      headers: { "Content-Type": "application/json", "X-Scanner-Key": k }, body: JSON.stringify({ key: "auto-insurance", query: "auto insurance", at, ads }) });
    assert.equal((await ingest("2026-11-01T06:00:00Z", [ad("A")], "wrong")).status, 401, "scanner key required");
    // week 1: A leads, C is near the bottom
    const w1 = ["A", "B", "D", "E", "F", "G", "H", "I", "J", "C"].map((id, i) => ({ ...ad(id), rank: i + 1 }));
    assert.equal((await (await ingest("2026-11-01T06:00:00Z", w1)).json()).ok, true);
    // week 2: C jumps to #2 as a scaled video; K is new at #3
    const w2 = ["A", "C", "K", "B", "D", "E", "F", "G", "H", "I"].map((id, i) => ({ ...ad(id, id === "C" ? { media: "video", dup: 4, start: "1 Nov 2026" } : {}), rank: i + 1 }));
    assert.equal((await (await ingest("2026-11-08T06:00:00Z", w2)).json()).ok, true);

    const get = async (q) => (await fetch(base + "/api/admin/trends?cat=auto-insurance" + q, { headers: admin })).json();
    let d = await get("&sort=impressions");
    assert.equal(d.latest.n, 10); assert.equal(d.history.days, 2);
    assert.deepEqual(d.ads.slice(0, 3).map((a) => a.id), ["A", "C", "K"]);
    d = await get("&sort=rising");
    assert.equal(d.ads[0].id, "C", "#10 -> #2 is the biggest climb");
    assert.ok(d.ads.some((a) => a.id === "K"), "a new entrant in the top 40% rises from zero");
    assert.ok(d.ads.some((a) => a.id === "C" && a.tags.includes("Rising") && a.tags.includes("Scaled")));
    assert.ok(!d.ads.some((a) => a.id === "B"), "ads outside the top 40% never count as rising");
    d = await get("&media=video");
    assert.deepEqual(d.ads.map((a) => a.id), ["C"]);
    d = await get("");
    assert.ok(d.ads.find((a) => a.id === "A").tags.includes("Long-running"), "live since 1 Sep");
    assert.ok(d.strategy && d.strategy.ctas[0][0] === "Get Quote");
    assert.equal((await fetch(base + "/api/admin/trends")).status, 401);
    const page = await fetch(base + "/admin/trends", { redirect: "manual" });
    assert.equal(page.status, 302);
  } finally { server.kill(); }
});
