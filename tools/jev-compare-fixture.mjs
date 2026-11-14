/* Jev compare — run in CI before every deploy (.github/workflows/deploy.yml).
   A stand-in for TypeSafe's System One API checks every request the way the real one is documented to
   (docs.typesafe.ai/images): image header present, every asset base64 JPEG/PNG and referenced from the state,
   question shapes valid. It answers like Jev would (calibrated choice probabilities, 0-4 scores, nouls), and
   refuses video requests without the long-context header with max_tokens_exceeded, so the fallback is tested.
   Checks: auth, key required, item limits, image ranking, video fallback, stored thumbnails, history, delete. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
// a real 1x1 JPEG; the stand-in does not decode pixels, the browser is what sizes frames for Jev
const JPEG = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

function standInJev(seen) {
  return http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const fail = (code, detail) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify({ detail })); };
      if (req.headers.authorization !== "Bearer apikey_fixture_0123456789abcdefghij") return fail(401, "bad key");
      if (req.headers["typesafe-danger-zone-images"] !== "true") return fail(400, "images need TypeSafe-Danger-Zone-Images: true");
      const b = JSON.parse(raw);
      seen.push({ headers: req.headers, body: b });
      if (b.model !== "jev-latest" || !b.state || !b.questions) return fail(422, "bad body");
      const stateText = JSON.stringify(b.state);
      for (const [k, a] of Object.entries(b.assets || {})) {
        if (a.type !== "image" || !["jpg", "jpeg", "png"].includes(a.format) || !/^[A-Za-z0-9+/]+={0,2}$/.test(a.data_base64 || "")) return fail(400, "bad asset " + k);
        if (!stateText.includes(k)) return fail(400, "unreferenced asset " + k);
      }
      const nAssets = Object.keys(b.assets || {}).length;
      if (nAssets > 6 && req.headers["typesafe-danger-zone-long-context"] !== "true") return fail(400, { code: "max_tokens_exceeded", message: "max_tokens_exceeded" });
      const keys = Object.keys(b.state.creatives);
      const answers = {};
      for (const [id, q] of Object.entries(b.questions)) {
        if (q.type === "choice") {
          const opts = Object.keys(q.criteria);
          const p = Object.fromEntries(opts.map((o) => [o, o === "B" ? 0.6 : 0.4 / (opts.length - 1)]));
          answers[id] = { type: "choice", choice: "B", confidence: 0.55, probabilities: p };
        } else if (q.type === "score") {
          if (!Array.isArray(q.criteria) || q.criteria.length !== 5) return fail(422, "score needs 5 levels");
          const k = id.split("_").pop();
          answers[id] = { type: "score", score: k === "B" ? 3.2 : k === "A" ? 2.1 : 1.4, confidence: 0.5, legend: {}, probabilities: {} };
        } else if (q.type === "noul") {
          answers[id] = { type: "noul", noul: id.endsWith("_B") ? 0.81 : 0.33 };
        } else return fail(422, "unknown question type");
      }
      if (!keys.length) return fail(422, "no creatives");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ model: "jev-1.14.0", answers, usage: { input_tokens: 1000, output_tokens: 10 } }));
    });
  });
}

test("jev compare: images and videos sent to Jev 1.14, ranked, stored", { timeout: 90000 }, async () => {
  const seen = [];
  const jev = standInJev(seen);
  await new Promise((r) => jev.listen(8946, "127.0.0.1", r));
  const scratch = path.resolve(root, "..", "attribution-tests");
  fs.mkdirSync(scratch, { recursive: true });
  const data = fs.mkdtempSync(path.join(scratch, "jevcmp-"));
  const port = 8944, base = "http://127.0.0.1:" + port, key = "jev-compare-fixture-only";
  const server = spawn(process.execPath, ["src/server/server.js"], {
    cwd: root, windowsHide: true,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, ADMIN_USER: "admin", ADMIN_PASS: key, APP_URL: base,
      JEV_ENDPOINT: "http://127.0.0.1:8946/v1/systemone", META_CAPI_TOKEN: "", LITESTREAM_BUCKET: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (b) => { log += b; });
  server.stderr.on("data", (b) => { log += b; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const H = { "X-Admin-Key": key, "Content-Type": "application/json" };
  const post = (u, body, headers = H) => fetch(base + u, { method: "POST", headers, body: JSON.stringify(body) });
  const img = (name) => ({ name, caption: "Compare rates in minutes", frames: [{ t: 0, b64: JPEG, format: "jpeg" }] });
  const vid = (name) => ({ name, duration: 14.2, frames: [0.3, 1.5, 3, 7.1, 10.7, 13.8].map((t) => ({ t, b64: JPEG, format: "jpeg" })) });
  try {
    for (let i = 0; i < 150; i++) {
      if (server.exitCode !== null) throw new Error("server exited: " + log.slice(-1500));
      try { if ((await fetch(base + "/admin/login")).status === 200) break; } catch {}
      await sleep(100);
    }
    // admin only
    assert.equal((await post("/api/admin/jev/compare", {}, { "Content-Type": "application/json" })).status, 401);
    // no key yet
    let d = await (await post("/api/admin/jev/compare", { kind: "image", items: [img("A"), img("B")] })).json();
    assert.equal(d.ok, false); assert.match(d.error, /no key set/i);
    assert.equal((await (await post("/api/admin/jev/key", { key: "apikey_fixture_0123456789abcdefghij" })).json()).ok, true);
    // limits
    d = await (await post("/api/admin/jev/compare", { kind: "image", items: [img("only one")] })).json();
    assert.equal(d.ok, false); assert.match(d.error, /2 to 6/);

    // images: which creative works better
    d = await (await post("/api/admin/jev/compare", { kind: "image", items: [img("Short promise"), img("Texas drivers"), img("Pet angle")] })).json();
    assert.equal(d.ok, true, JSON.stringify(d));
    const req1 = seen[seen.length - 1];
    assert.equal(Object.keys(req1.body.assets).length, 3, "one asset per image");
    assert.equal(req1.body.state.goal, "the most leads (completed quote requests) for the money spent");
    assert.ok(req1.body.state.what_works_in_this_market, "market notes go to Jev by default");
    assert.ok(req1.body.questions.best && req1.body.questions.stop_A && req1.body.questions.fit_C && req1.body.questions.worth_B);
    assert.equal(d.run.result.ranking[0].key, "B");
    assert.equal(d.run.result.ranking[0].name, "Texas drivers");
    const jevRank = d.run.result.engines.jev.ranking;
    assert.equal(jevRank[0].pBest, 0.6);
    assert.equal(jevRank[0].composite, 0.8, "3.2 of 4 on every dimension");
    assert.equal(jevRank[0].worth, 0.81);
    assert.equal(d.run.result.engines.gemini, null, "no Gemini key: Jev alone");
    assert.match(d.run.result.errors.gemini, /no Gemini key/);
    const thumb = await fetch(base + "/api/admin/jev/compare/thumb?id=" + d.run.id + "_B", { headers: H });
    assert.equal(thumb.status, 200); assert.equal(thumb.headers.get("content-type"), "image/jpeg");

    // videos: which video gets more sales — 12 frames trips the stand-in's context limit, so the long-context retry runs
    const before = seen.length;
    d = await (await post("/api/admin/jev/compare", { kind: "video", context: { product: "Car insurance quotes", audience: "US drivers", notes: "x", useNotes: false }, items: [vid("Hook first"), vid("Testimonial")] })).json();
    assert.equal(d.ok, true, JSON.stringify(d));
    assert.equal(seen.length - before, 2, "first try refused as too long, second with the long-context header");
    const req2 = seen[seen.length - 1];
    assert.equal(req2.headers["typesafe-danger-zone-long-context"], "true");
    assert.equal(req2.body.state.creatives.A.frames_in_order.length, 6);
    assert.equal(req2.body.state.creatives.A.frames_in_order[2].at_second, 3);
    assert.equal(req2.body.state.what_works_in_this_market, undefined, "notes left out when unticked");
    assert.ok(req2.body.questions.hook_A && req2.body.questions.cta_B);
    assert.equal(d.run.result.longContext, true);
    assert.equal(d.run.result.ranking[0].name, "Testimonial");
    assert.equal((await fetch(base + "/api/admin/jev/compare/thumb?id=" + d.run.id + "_A_5", { headers: H })).status, 200);

    // history + delete
    let runs = await (await fetch(base + "/api/admin/jev/compare/runs", { headers: H })).json();
    assert.equal(runs.keySet, true); assert.equal(runs.runs.length, 2);
    assert.equal(runs.context.product.length > 0, true);
    assert.equal((await (await post("/api/admin/jev/compare/delete", { id: d.run.id })).json()).deleted, 1);
    assert.equal((await fetch(base + "/api/admin/jev/compare/thumb?id=" + d.run.id + "_A_5", { headers: H })).status, 404, "its frames are gone too");
    runs = await (await fetch(base + "/api/admin/jev/compare/runs", { headers: H })).json();
    assert.equal(runs.runs.length, 1);
  } finally {
    server.kill();
    jev.close();
  }
});

/* Stand-in for the Gemini API: Files API resumable upload (PROCESSING -> ACTIVE), Flash generateContent returning the
   tagging JSON, and Gemini Decisions (POST /v1beta/decisions, shape from Google's Gen AI SDK 3.3.0 types). */
function standInGemini(seen) {
  const KEY = "AIzaFixtureKey0123456789abcdefghijkl";
  let polls = 0;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const json = (code, body, extra) => { res.writeHead(code, { "Content-Type": "application/json", ...(extra || {}) }); res.end(JSON.stringify(body)); };
      const base = "http://127.0.0.1:8947";
      if (req.url.startsWith("/upload-session/")) {
        seen.push({ kind: "bytes", n: raw.length, cmd: req.headers["x-goog-upload-command"] });
        return json(200, { file: { name: "files/v" + seen.length, uri: base + "/v1beta/files/v" + seen.length, mimeType: "video/mp4", state: "PROCESSING" } });
      }
      if (req.headers["x-goog-api-key"] !== KEY) return json(403, { error: { message: "API key not valid", status: "PERMISSION_DENIED" } });
      if (req.method === "POST" && req.url === "/upload/v1beta/files") {
        if (req.headers["x-goog-upload-protocol"] !== "resumable" || req.headers["x-goog-upload-command"] !== "start") return json(400, { error: { message: "bad start" } });
        return json(200, {}, { "x-goog-upload-url": base + "/upload-session/" + seen.length });
      }
      if (req.method === "GET" && req.url.startsWith("/v1beta/files/")) { polls++; return json(200, { name: req.url.slice(8), uri: base + req.url, mimeType: "video/mp4", state: "ACTIVE" }); }
      if (req.method === "POST" && /:generateContent$/.test(req.url)) {
        const b = JSON.parse(raw);
        seen.push({ kind: "flash", url: req.url, body: b });
        const media = b.contents[0].parts[0];
        if (!media.file_data && !media.inline_data) return json(400, { error: { message: "no media" } });
        const f = { format: "ugc_talking_head", hook_type: "state_callout", hook_text: "Texas drivers, listen up", persona: "adult_30_55", voiceover: true, captions: true,
          cta_text: "Tap Get Quote", mentions_state: "Texas", main_claim: "Compare car insurance rates in minutes", transcript: "Texas drivers, listen up...",
          policy_risks: media.file_data && /v5$|v10$/.test(media.file_data.file_uri) ? ["savings_or_price_claim", "made_up_thing"] : [], summary: "A woman talks to camera." };
        return json(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(f) }] } }], usageMetadata: { promptTokenCount: 9000, candidatesTokenCount: 300 } });
      }
      if (req.method === "POST" && req.url === "/v1beta/decisions") {
        const b = JSON.parse(raw);
        seen.push({ kind: "decisions", body: b });
        if (b.model !== "models/gemini-decision-1" || !Array.isArray(b.input) || !b.questions) return json(400, { error: { message: "bad body" } });
        const keys = Object.keys(b.questions.best.criteria);
        const answers = {};
        for (const [id, q] of Object.entries(b.questions)) {
          const k = id.split("_").pop();
          if (q.type === "choice") answers[id] = { type: "choice", choice: "C", confidence: 0.7, probabilities: Object.fromEntries(keys.map((o) => [o, o === "C" ? 0.7 : 0.3 / (keys.length - 1)])) };
          else if (q.type === "score") answers[id] = { type: "score", score: k === "C" ? 3.6 : 2, confidence: 0.6, legend: {}, probabilities: {} };
          else if (id.startsWith("policy_")) answers[id] = { type: "noul", noul: k === "E" ? 0.8 : 0.1, confidence: 0.8 };
          else answers[id] = { type: "noul", noul: k === "C" ? 0.9 : 0.4, confidence: 0.6 };
        }
        return json(200, { answers, usage: { total_input_tokens: 90000 } });
      }
      json(404, { error: { message: "not found " + req.url } });
    });
  });
  return { srv, KEY, polls: () => polls };
}

test("jev compare: Gemini watches uploaded videos beside Jev; 5 videos, combined ranking, policy risk, cost", { timeout: 90000 }, async () => {
  const jevSeen = [], gemSeen = [];
  const jev = standInJev(jevSeen), gem = standInGemini(gemSeen);
  await new Promise((r) => jev.listen(8948, "127.0.0.1", r));
  await new Promise((r) => gem.srv.listen(8947, "127.0.0.1", r));
  const scratch = path.resolve(root, "..", "attribution-tests");
  fs.mkdirSync(scratch, { recursive: true });
  const data = fs.mkdtempSync(path.join(scratch, "jevgem-"));
  const port = 8945, base = "http://127.0.0.1:" + port, key = "jev-gemini-fixture-only";
  const server = spawn(process.execPath, ["src/server/server.js"], {
    cwd: root, windowsHide: true,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, ADMIN_USER: "admin", ADMIN_PASS: key, APP_URL: base,
      JEV_ENDPOINT: "http://127.0.0.1:8948/v1/systemone", GEMINI_BASE: "http://127.0.0.1:8947", META_CAPI_TOKEN: "", LITESTREAM_BUCKET: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (b) => { log += b; });
  server.stderr.on("data", (b) => { log += b; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const H = { "X-Admin-Key": key, "Content-Type": "application/json" };
  const post = (u, body) => fetch(base + u, { method: "POST", headers: H, body: JSON.stringify(body) });
  const upload = (bytes, type = "video/mp4") => fetch(base + "/api/admin/jev/compare/upload", { method: "POST", headers: { "X-Admin-Key": key, "Content-Type": type, "X-File-Name": "ad.mp4" }, body: bytes });
  try {
    for (let i = 0; i < 150; i++) {
      if (server.exitCode !== null) throw new Error("server exited: " + log.slice(-1500));
      try { if ((await fetch(base + "/admin/login")).status === 200) break; } catch {}
      await sleep(100);
    }
    let d = await (await upload(Buffer.from("fake mp4"))).json();
    assert.equal(d.ok, false); assert.match(d.error, /Gemini key not set/);
    assert.equal((await (await post("/api/admin/jev/compare/gemini-key", { key: "short" })).json()).ok, false);
    assert.equal((await (await post("/api/admin/jev/compare/gemini-key", { key: gem.KEY })).json()).ok, true);
    assert.equal((await (await post("/api/admin/jev/key", { key: "apikey_fixture_0123456789abcdefghij" })).json()).ok, true);
    let runs = await (await fetch(base + "/api/admin/jev/compare/runs", { headers: H })).json();
    assert.equal(runs.geminiKeySet, true); assert.equal(runs.limits.video.max, 10);

    d = await (await upload(Buffer.from("not a video"), "text/plain")).json();
    assert.equal(d.ok, false); assert.match(d.error, /video file/);
    const videos = [];
    for (let i = 0; i < 5; i++) {
      d = await (await upload(Buffer.alloc(2048, i))).json();
      assert.equal(d.ok, true, JSON.stringify(d));
      assert.match(d.video.uri, /^http:\/\/127\.0\.0\.1:8947\/v1beta\/files\//);
      videos.push(d.video);
    }
    assert.ok(gem.polls() >= 5, "waited for each video to become ACTIVE");
    assert.equal(gemSeen.filter((s) => s.kind === "bytes")[0].n, 2048, "the whole file reached Gemini");

    // a video address that isn't Google's is refused
    const vid = (name, v) => ({ name, duration: 14.2, video: v, frames: [0.3, 1.5, 3, 7.1, 10.7, 13.8].map((t) => ({ t, b64: JPEG, format: "jpeg" })) });
    d = await (await post("/api/admin/jev/compare", { kind: "video", items: [vid("A", { uri: "https://evil.example/x", mime: "video/mp4" }), vid("B", videos[1])] })).json();
    assert.equal(d.ok, false); assert.match(d.error, /bad Gemini file address/);

    const names = ["Hook first", "Testimonial", "Texas callout", "Street interview", "Save $500 claim"];
    d = await (await post("/api/admin/jev/compare", { kind: "video", items: names.map((n, i) => vid(n, videos[i])) })).json();
    assert.equal(d.ok, true, JSON.stringify(d) + log.slice(-800));
    const r = d.run.result;

    // Gemini: one Decisions request with every video, plus a Flash breakdown per video
    const dec = gemSeen.filter((s) => s.kind === "decisions").pop().body;
    assert.equal(dec.input.filter((b) => b.type === "video").length, 5);
    assert.deepEqual(Object.keys(dec.questions.best.criteria), ["A", "B", "C", "D", "E"]);
    assert.ok(dec.questions.policy_E && dec.questions.hook_A && dec.questions.cta_E && dec.questions.worth_C);
    assert.match(JSON.parse(dec.input[0].text).goal, /leads/);
    assert.equal(gemSeen.filter((s) => s.kind === "flash").length, 5);
    assert.ok(dec.input[1].text.includes("state_callout"), "Flash breakdown goes to Decisions");
    assert.equal(r.engines.gemini.ranking[0].name, "Texas callout");
    assert.equal(r.engines.gemini.ranking[0].pBest, 0.7);
    const e = r.engines.gemini.ranking.find((x) => x.key === "E");
    assert.equal(e.policyRisk, 0.8);
    assert.deepEqual(e.features.policy_risks, ["savings_or_price_claim"], "unknown risk labels dropped");

    // Jev: 5 videos don't fit one request, so groups of 4 + 1, scored without a direct pick
    const jevReqs = jevSeen.filter((s) => s.body.state.creatives);
    assert.ok(jevReqs.every((s) => !s.body.questions.best), "no direct pick across groups");
    assert.deepEqual([...new Set(jevReqs.map((s) => Object.keys(s.body.state.creatives).length))].sort(), [1, 4]);
    assert.equal(r.engines.jev.grouped, true);
    assert.equal(r.engines.jev.ranking.length, 5);
    assert.equal(r.engines.jev.ranking[0].name, "Testimonial", "stand-in Jev scores local B highest");

    // combined: both engines vote; they disagree here, so it's a close call, not a strong pick
    assert.equal(r.ranking.length, 5);
    assert.equal(r.agree, false);
    assert.equal(r.strong, false);
    assert.equal(r.ranking[0].name, "Texas callout");
    assert.ok(r.ranking.every((x) => x.gemini != null && x.jev != null));
    assert.ok(Math.abs(r.ranking.reduce((a, x) => a + x.combined, 0) - 1) < 0.01, "combined shares add up to 1");
    assert.equal(r.cost.usage.decisions.in, 90000);
    assert.equal(r.cost.usage.flash.in, 45000);
    assert.ok(r.cost.total > 0 && r.cost.total < 0.1, "a few cents at most: " + r.cost.total);
    assert.equal((await fetch(base + "/api/admin/jev/compare/thumb?id=" + d.run.id + "_E_5", { headers: H })).status, 200);

    // images go to Gemini inline; turning Jev off runs Gemini alone
    const img = (name) => ({ name, frames: [{ t: 0, b64: JPEG, format: "jpeg" }] });
    d = await (await post("/api/admin/jev/compare", { kind: "image", engines: { jev: false }, items: [img("One"), img("Two"), img("Three")] })).json();
    assert.equal(d.ok, true, JSON.stringify(d));
    const dec2 = gemSeen.filter((s) => s.kind === "decisions").pop().body;
    assert.equal(dec2.input.filter((b) => b.type === "image" && b.data === JPEG).length, 3);
    assert.equal(d.run.result.engines.jev, null);
    assert.match(d.run.result.errors.jev, /switched off/);
    assert.equal(d.run.result.agree, null);
    assert.equal(d.run.result.strong, true, "Gemini alone, 70% on #1, low policy risk");

    // a bad Gemini key is reported, and Jev still answers
    assert.equal((await (await post("/api/admin/jev/compare/gemini-key", { key: "AIzaWrongKey0123456789abcdefghijklmn" })).json()).ok, true);
    d = await (await post("/api/admin/jev/compare", { kind: "image", items: [img("One"), img("Two")] })).json();
    assert.equal(d.ok, true);
    assert.match(d.run.result.errors.gemini, /403/);
    assert.ok(d.run.result.engines.jev);
  } finally {
    server.kill();
    jev.close();
    gem.srv.close();
  }
});
