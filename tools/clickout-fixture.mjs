/* Click-out funnel — run in CI before every deploy (.github/workflows/deploy.yml).
   Against a real server on a throwaway database:
     1. the ZIP check places ZIPs in states and applies Rohit's tiers (Tier 1 never, Tier 2/3 opt-in);
     2. /go sends blocked states back to the page, never to the offer, and records them;
     3. with no offer link set, /go shows a holding page instead of redirecting anywhere;
     4. with a link set, /go records the click and 302s to the link with its placeholders filled;
     5. the admin page and API need a login. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

test("click-out funnel: ZIP tiers, blocking, offer redirect, admin", { timeout: 90000 }, async () => {
  const scratch = path.resolve(root, "..", "attribution-tests");
  fs.mkdirSync(scratch, { recursive: true });
  const data = fs.mkdtempSync(path.join(scratch, "clickout-"));
  const port = 8943, base = "http://127.0.0.1:" + port, key = "clickout-fixture-only";
  const server = spawn(process.execPath, ["src/server/server.js"], {
    cwd: root, windowsHide: true,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, ADMIN_USER: "admin", ADMIN_PASS: key,
      APP_URL: base, CLICKOUT_URL: "", META_CAPI_TOKEN: "", LITESTREAM_BUCKET: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (b) => { log += b; });
  server.stderr.on("data", (b) => { log += b; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const admin = { "X-Admin-Key": key, "Content-Type": "application/json" };
  const get = (u, opt = {}) => fetch(base + u, { redirect: "manual", ...opt });
  try {
    for (let i = 0; i < 150; i++) {
      if (server.exitCode !== null) throw new Error("server exited: " + log.slice(-1500));
      try { if ((await fetch(base + "/admin/login")).status === 200) break; } catch {}
      await sleep(100);
    }

    // 1: ZIP -> state -> tier
    const check = async (zip) => (await get("/api/clickout/check?zip=" + zip)).json();
    assert.deepEqual(await check("75201"), { ok: true, state: "TX", stateName: "Texas", allowed: true });
    assert.equal((await check("90210")).allowed, false, "CA is Tier 1");
    assert.equal((await check("33101")).allowed, false, "FL is Tier 2, blocked by default");
    assert.equal((await check("02903")).allowed, false, "RI is Tier 3, blocked by default");
    assert.equal((await check("00601")).ok, false, "Puerto Rico is not served");
    assert.equal((await check("abc")).ok, false);
    // a visitor turned away on the page is recorded once, however often they retry the same ZIP
    await check("90210&sid=nh_fixture_ca&utm_campaign=leak");
    await check("90210&sid=nh_fixture_ca&utm_campaign=leak");

    // 2: a blocked state never reaches the offer
    let r = await get("/go?zip=90210&insured=yes&cid=co_fixture_ca");
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/auto-insurance?blocked=CA");

    // 3: no single offer link set -> the auto-insurance offers page, carrying the click id
    r = await get("/go?zip=75201&insured=no&cid=co_fixture_nourl");
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/offers/auto-insurance?cid=co_fixture_nourl");

    // 5a: settings need a login
    r = await get("/api/admin/clicks/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(r.status, 401);
    r = await get("/admin/clicks");
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/admin/login");
    r = await get("/api/admin/clicks/settings", { method: "POST", headers: admin, body: JSON.stringify({ offerUrl: "javascript:alert(1)" }) });
    assert.equal(r.status, 400, "only http(s) offer links are accepted");

    // 4: link set -> recorded + redirected with placeholders filled
    r = await get("/api/admin/clicks/settings", { method: "POST", headers: admin,
      body: JSON.stringify({ offerUrl: "https://offers.example.com/aff?o=7&sub1={click_id}&sub2={state}&sub3={utm_campaign}", allowTier2: false, allowTier3: true }) });
    assert.equal(r.status, 200);
    r = await get("/go?zip=75201&insured=yes&cid=co_fixture_tx&sid=nh_fixture&utm_source=facebook&utm_campaign=TX%20Drivers&utm_content=ad_one");
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "https://offers.example.com/aff?o=7&sub1=co_fixture_tx&sub2=TX&sub3=TX%20Drivers");
    // Tier 3 now allowed, Tier 1 still never
    assert.equal((await check("02903")).allowed, true, "RI allowed once Tier 3 is ticked");
    r = await get("/go?zip=99501&insured=yes&cid=co_fixture_ak");
    assert.equal(r.headers.get("location"), "/auto-insurance?blocked=AK", "Tier 1 has no override");

    // 5b: the numbers
    const s = await (await get("/api/admin/clicks", { headers: admin })).json();
    assert.equal(s.configured, true);
    assert.equal(s.totals.today.sent, 2);          // 1 to the offer link + 1 to the offers page
    // page checks: CA, FL, RI (no sid) + CA once for nh_fixture_ca; /go: CA, AK
    assert.equal(s.totals.today.blocked, 6);
    assert.ok(s.recent.some((x) => x.outcome === "blocked" && x.utm_campaign === "leak"), "blocked visit keeps its campaign");
    assert.equal(s.totals.today.offers, 1);
    const sent = s.recent.find((x) => x.outcome === "sent");
    assert.equal(sent.state, "TX");
    assert.equal(sent.utm_content, "ad_one");
    assert.equal(sent.dest_host, "offers.example.com");
  } finally {
    server.kill();
  }
});
