/* Strategy (Ferum's creative strategist) — run in CI. A stub Gemini (GEMINI_BASE) and a stub website stand in
   for the outside world. Checks: login guard, reading a site into a draft profile, saving brand + watchlist,
   competitor suggestions merged with advertisers seen in scans, and that an answer is built from the scan
   data, comes back as a card, and lists its sources. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

test("strategy: brand, watchlist, grounded answers", { timeout: 90000 }, async () => {
  const prompts = [];
  const gem = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const j = JSON.parse(b), sys = j.systemInstruction.parts[0].text, user = j.contents.at(-1).parts[0].text;
      prompts.push({ sys, user });
      let out;
      if (/brand profiles/.test(sys)) out = { name: "SmartRate", industry: "Auto insurance comparison", tagline: "Compare in minutes", context: "Compares quotes.", categories: ["Auto insurance"], usps: ["Free to use"] };
      else if (/breaking down a competitor/.test(sys)) out = { summary: "Driver reads old vs new price.", hook: { text: "I was paying $214", type: "price", why: "number first" }, scores: { hook: 9 }, our_version: { hook: "Same car, $75 less" } };
      else if (/market analyst/.test(sys)) out = { competitors: [{ name: "NerdWallet", domain: "nerdwallet.com", why: "Same buyer" }, { name: "The Zebra", domain: "thezebra.com", why: "Comparison" }] };
      else out = { verdict: { tag: "SCALE", line: "NerdWallet's video is climbing." }, metrics: [{ label: "Placement", value: "#2 of 3", delta: "+50 pts", tone: "good" }],
        table: { title: "Angles", rows: [{ label: "Price anchor", value: "2 ads", badge: "untested" }] }, read: "Numbers up front.", next: ["Shoot a 15s price-anchor video"],
        sources: ["trends:auto-insurance", "watch:nerdwallet"], confidence: 72, follow_ups: ["What hooks?"] };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] }, finishReason: "STOP" }] }));
    });
  });
  const site = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "text/html" });
    res.end('<html><head><title>SmartRate | Compare car insurance</title><meta name="description" content="Compare car insurance quotes."></head><body><script>x()</script><h1>Save on car insurance</h1></body></html>'); });
  await new Promise((r) => gem.listen(8951, "127.0.0.1", r));
  await new Promise((r) => site.listen(8952, "127.0.0.1", r));

  const scratch = path.resolve(root, "..", "attribution-tests");
  fs.mkdirSync(scratch, { recursive: true });
  const data = fs.mkdtempSync(path.join(scratch, "strategy-"));
  const port = 8950, base = "http://127.0.0.1:" + port, key = "strategy-fixture-only";
  const server = spawn(process.execPath, ["src/server/server.js"], {
    cwd: root, windowsHide: true,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, ADMIN_USER: "admin", ADMIN_PASS: key, APP_URL: base, META_CAPI_TOKEN: "", LITESTREAM_BUCKET: "",
      GEMINI_BASE: "http://127.0.0.1:8951", GEMINI_API_KEY: "stub", STRATEGIST_ALLOW_LOCAL: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = ""; server.stdout.on("data", (b) => { log += b; }); server.stderr.on("data", (b) => { log += b; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const H = { "Content-Type": "application/json", "X-Admin-Key": key };
  const post = async (p, body) => (await fetch(base + "/api/admin/strategy" + p, { method: "POST", headers: H, body: JSON.stringify(body) })).json();
  try {
    for (let i = 0; i < 150; i++) {
      if (server.exitCode !== null) throw new Error("server exited: " + log.slice(-1500));
      try { if ((await fetch(base + "/admin/login")).status === 200) break; } catch {}
      await sleep(100);
    }
    assert.equal((await fetch(base + "/api/admin/strategy")).status, 401, "admin login required");
    assert.equal((await fetch(base + "/admin/strategy", { redirect: "manual" })).status, 302);

    // a scan with a watched competitor in it
    const ads = ["NerdWallet", "Brand B", "Brand C", "Brand D"].map((a, i) => ({ id: "X" + i, rank: i + 1, advertiser: a, start: "1 Sep 2026", dup: i === 3 ? 4 : 1,
      media: i === 1 || i === 2 ? "image" : "video", cta: "Get Quote", copy: ["Compare rates"], video: i === 0 ? "https://127.0.0.1:1/v.mp4" : "" }));
    assert.equal((await (await fetch(base + "/api/admin/trends/import", { method: "POST", headers: H, body: JSON.stringify({ v: 1, query: "auto insurance", country: "US", ads }) })).json()).ok, true);

    const draft = await post("/fetch", { url: "http://127.0.0.1:8952/" });
    assert.equal(draft.ok, true, JSON.stringify(draft));
    assert.equal(draft.brand.name, "SmartRate");
    assert.ok(prompts[0].user.includes("Save on car insurance") && !prompts[0].user.includes("x()"), "page text without scripts");
    assert.equal((await post("/brand", { brand: { name: "" } })).ok, false, "name required");
    assert.equal((await post("/brand", { brand: draft.brand })).ok, true);

    const sug = await post("/suggest", {});
    const nw = sug.suggestions.find((s) => s.name === "NerdWallet");
    assert.ok(nw && nw.ads === 1 && nw.bestRank === 1, "suggestion carries its ads from the scans");
    let st = await (await fetch(base + "/api/admin/strategy", { headers: H })).json();
    assert.ok(st.watch[0].self && st.watch[0].name === "SmartRate", "own brand goes on the watchlist first");
    await post("/watch", { watch: [...st.watch, { name: "NerdWallet", domain: "nerdwallet.com" }] });

    const a = await post("/ask", { q: "Which competitor ads are scaling?" });
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(a.card.verdict.tag, "SCALE");
    assert.equal(a.card.metrics[0].tone, "good");
    assert.deepEqual(a.sources.map((s) => s.id), ["trends:auto-insurance", "watch:nerdwallet"]);
    const ask = prompts.at(-1).user;
    assert.ok(ask.includes("DATA [trends:auto-insurance]") && ask.includes("DATA [watch:nerdwallet]") && ask.includes("DATA [brand]"), "grounded in scans, watchlist and brand");

    st = await (await fetch(base + "/api/admin/strategy", { headers: H })).json();
    assert.equal(st.chat.length, 2); assert.equal(st.chat[1].card.verdict.tag, "SCALE");
    assert.ok(st.board.some((b) => b.advertiser === "NerdWallet"), "watched ads on the board");
    assert.ok(st.signals.some((s) => /NerdWallet: 1 ads/.test(s.text)), "watch signal chip");
    // video ranking: placement 40 + momentum 20 + staying 20 + longevity 10 + scaling 10, every part shown
    const vids = st.videos;
    assert.deepEqual(vids.map((v) => v.advertiser), ["NerdWallet", "Brand D"], "only videos, best first");
    for (const v of vids) assert.equal(Math.round(v.parts.reduce((t, p) => t + p.pts, 0)), v.score);
    assert.equal(vids[1].parts.find((p) => p.key === "scaling").pts, 10, "4 copies = full scaling points");
    assert.equal(vids[0].video, "https://127.0.0.1:1/v.mp4");
    assert.ok(st.brands.find((b) => b.name === "NerdWallet" && b.ads === 1 && b.formats.video === 100), "brand breakdown");
    assert.ok(st.overview[0].video === 2 && st.overview[0].ads === 4);
    // AI breakdown of one video: the video link is dead here, so it falls back to the ad text, and is saved
    const vb = await post("/video", { id: "X0" });
    assert.equal(vb.ok, true, JSON.stringify(vb)); assert.equal(vb.source, "text only"); assert.equal(vb.note.hook.text, "I was paying $214");
    assert.equal((await post("/video", { id: "X0" })).cached, true, "second time comes from the saved breakdown");
    assert.equal((await post("/video", { id: "nope" })).ok, false);
    const a2 = await post("/ask", { q: "rank videos" });
    assert.ok(prompts.at(-1).user.includes("DATA [videos]") && prompts.at(-1).user.includes("I was paying $214"), "Ask sees the video ranking and saved breakdowns");
    assert.equal(a2.ok, true);
    assert.equal((await post("/clear", {})).ok, true);
  } finally { server.kill(); gem.close(); site.close(); }
});
