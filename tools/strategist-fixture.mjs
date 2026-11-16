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
import { DatabaseSync } from "node:sqlite";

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
    const ads = ["NerdWallet", "Brand B", "Brand C", "Brand D"].map((a, i) => ({ id: String(900000000 + i), rank: i + 1, advertiser: a, start: "1 Sep 2026", dup: i === 3 ? 4 : 1,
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
    const vb = await post("/video", { id: "900000000" });
    assert.equal(vb.ok, true, JSON.stringify(vb)); assert.equal(vb.source, "text only"); assert.equal(vb.note.hook.text, "I was paying $214");
    assert.equal((await post("/video", { id: "900000000" })).cached, true, "second time comes from the saved breakdown");
    assert.equal((await post("/video", { id: "nope" })).ok, false);
    const a2 = await post("/ask", { q: "rank videos" });
    assert.ok(prompts.at(-1).user.includes("DATA [videos]") && prompts.at(-1).user.includes("I was paying $214"), "Ask sees the video ranking and saved breakdowns");
    assert.equal(a2.ok, true);
    // ---- import guards: the same paste twice is stored once; rows without a Library ID are dropped
    const imp = (body) => fetch(base + "/api/admin/trends/import", { method: "POST", headers: H, body: JSON.stringify({ v: 1, query: "auto insurance", country: "US", ...body }) }).then((r) => r.json());
    const again = await imp({ ads, at: new Date().toISOString() });
    assert.equal(again.duplicate, true, "double paste is not stored twice");
    const junk = await imp({ ads: [{ id: "", advertiser: "x" }, { advertiser: "y" }] });
    assert.equal(junk.ok, false, "a scan with no Library IDs is refused");

    // ---- saved ads, tracked across scans: three scans 4 days apart; NerdWallet's ad falls out
    const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
    const row = (id, rank, adv) => ({ id, rank, advertiser: adv, start: "1 Sep 2026", dup: 1, media: "video", cta: "Get Quote", copy: ["x"] });
    const deep = (extra) => Array.from({ length: 30 }, (_, i) => row(String(800000000 + i), i + 1, "Filler " + i)).concat(extra);
    assert.equal((await imp({ at: day(12), ads: deep([row("700000001", 31, "Rising Co"), row("700000002", 32, "Fader")]).map((a, i) => ({ ...a, rank: a.id === "700000002" ? 0.5 : i + 2 })) })).ok, true);
    assert.equal((await imp({ at: day(8), ads: deep([row("700000001", 31, "Rising Co")]) })).ok, true);
    // newest scan (today, later than the 4-ad scan above, so it is the one that counts for today)
    assert.equal((await imp({ ads: [row("700000001", 1, "Rising Co")].concat(deep([]).map((a) => ({ ...a, rank: a.rank + 1 }))) })).ok, true);
    let sv = await post("/save", { text: "https://www.facebook.com/ads/library/?id=700000001 and 700000002 plus 123456789012", note: "watch these" });
    assert.equal(sv.ok, true); assert.equal(sv.added, 3); assert.equal(sv.saved.length, 3);
    const S = Object.fromEntries(sv.saved.map((x) => [x.id, x]));
    assert.equal(S["700000001"].verdict, "GAINING", JSON.stringify(S["700000001"].evidence));
    assert.equal(S["700000002"].verdict, "GONE", JSON.stringify(S["700000002"].evidence));
    assert.equal(S["123456789012"].verdict, "NOT SEEN");
    assert.equal(S["700000001"].note, "watch these");
    assert.ok(S["700000001"].history.length >= 3 && S["700000001"].history.some((h) => h.rank == null) === false);
    assert.equal((await post("/save", { text: "no ids here" })).ok, false);
    sv = await post("/unsave", { id: "123456789012" }); assert.equal(sv.saved.length, 2);
    st = await (await fetch(base + "/api/admin/strategy", { headers: H })).json();
    assert.ok(st.verdicts.length > 10 && st.verdictCounts.GAINING >= 1, "every ad gets a verdict");

    // ---- our own ads: real visits and conversions per utm_content, nothing invented
    const db = new DatabaseSync(path.join(data, "nutriherbs.db"));
    const now = new Date().toISOString();
    const visit = db.prepare("INSERT INTO visits (session_id, first_seen, last_seen, utm_content) VALUES (?, ?, ?, ?)");
    for (let i = 0; i < 400; i++) visit.run("w" + i, now, now, "Winner Ad");
    for (let i = 0; i < 400; i++) visit.run("l" + i, now, now, "Loser Ad");
    for (let i = 0; i < 10; i++) visit.run("t" + i, now, now, "Tiny Ad");
    const co = db.prepare("INSERT INTO clickouts (click_id, created_at, outcome, session_id, utm_content) VALUES (?, ?, 'sent', ?, ?)");
    for (let i = 0; i < 120; i++) co.run("cw" + i, now, "w" + i, "Winner Ad");
    for (let i = 0; i < 12; i++) co.run("cl" + i, now, "l" + i, "Loser Ad");
    co.run("ct0", now, "t0", "Tiny Ad");
    db.close();
    const own = await post("/own", { days: 30 });
    assert.equal(own.ok, true); assert.equal(own.meta.connected, false);
    const O = Object.fromEntries(own.ads.map((a) => [a.key, a]));
    assert.equal(O["Winner Ad"].visits, 400); assert.equal(O["Winner Ad"].conversions, 120);
    assert.equal(O["Winner Ad"].clickouts, 120); assert.equal(O["Winner Ad"].leads, 0, "leads column is form leads only, never conversions");
    assert.equal(O["Winner Ad"].verdict, "SCALE"); assert.equal(O["Loser Ad"].verdict, "KILL"); assert.equal(O["Tiny Ad"].verdict, "KEEP TESTING");
    const a3 = await post("/ask", { q: "which ads work" });
    assert.ok(a3.ok && prompts.at(-1).user.includes("DATA [verdicts]") && prompts.at(-1).user.includes("DATA [saved]") && prompts.at(-1).user.includes("DATA [own]"), "Ask reads verdicts, saved ads and own results");
    assert.equal((await post("/clear", {})).ok, true);
  } finally { server.kill(); gem.close(); site.close(); }
});
