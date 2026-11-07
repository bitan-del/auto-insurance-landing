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
    assert.equal(d.ok, false); assert.match(d.error, /key not set/i);
    assert.equal((await (await post("/api/admin/jev/key", { key: "apikey_fixture_0123456789abcdefghij" })).json()).ok, true);
    // limits
    d = await (await post("/api/admin/jev/compare", { kind: "image", items: [img("only one")] })).json();
    assert.equal(d.ok, false); assert.match(d.error, /2 to 6/);

    // images: which creative works better
    d = await (await post("/api/admin/jev/compare", { kind: "image", items: [img("Short promise"), img("Texas drivers"), img("Pet angle")] })).json();
    assert.equal(d.ok, true, JSON.stringify(d));
    const req1 = seen[seen.length - 1];
    assert.equal(Object.keys(req1.body.assets).length, 3, "one asset per image");
    assert.equal(req1.body.state.goal, "the most sales (orders placed) for the money spent");
    assert.ok(req1.body.state.what_works_in_this_market, "market notes go to Jev by default");
    assert.ok(req1.body.questions.best && req1.body.questions.stop_A && req1.body.questions.fit_C && req1.body.questions.worth_B);
    assert.equal(d.run.result.ranking[0].key, "B");
    assert.equal(d.run.result.ranking[0].name, "Texas drivers");
    assert.equal(d.run.result.ranking[0].pBest, 0.6);
    assert.equal(d.run.result.ranking[0].composite, 0.8, "3.2 of 4 on every dimension");
    assert.equal(d.run.result.ranking[0].worth, 0.81);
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
