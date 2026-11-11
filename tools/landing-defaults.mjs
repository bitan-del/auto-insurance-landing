/* Landing defaults — run in CI before every deploy (.github/workflows/deploy.yml).
   Owner, 24 Sep 2026: "all the features that we have … any new page that we add should have
   these". The server adds the Insights scripts to every landing page it serves
   (withLandingDefaults in server.js); this test fails the deploy the moment that stops being
   true for ANY page — including one added after this file was written, because the page list
   is read out of server.js's own PAGES table rather than written down here.

   Checks, against a real server on a throwaway database:
     1. every code landing page (PAGES) serves heat.js and replay.js, each exactly once;
     2. a builder page (/p/<slug>) gets both too, and its tracker sends the ad parameters
        (utm_term / utm_content) and uses the shared nh_sid, which the recordings, the heat
        map, the lead and the order are all joined on;
     3. thank-you and policy pages get neither (a thank-you page shows the customer's name);
     4. the heat map preview (?nh_heatmap=1) blocks every outgoing request on both kinds. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const SKIP = /(thank[-_]?you|privacy|terms|refund|return|shipping|policy|admin|login|builder|404)/i;

function pagesTable() {
  const src = fs.readFileSync(path.join(root, "src/server/server.js"), "utf8");
  const a = src.indexOf("const PAGES = {");
  const b = src.indexOf("\n};", a);
  // eslint-disable-next-line no-new-func
  return Function("return (" + src.slice(a + "const PAGES = ".length, b + 2) + ")")();
}

test("every landing page carries the Insights defaults", { timeout: 90000 }, async () => {
  const scratch = path.resolve(root, "..", "attribution-tests");
  fs.mkdirSync(scratch, { recursive: true });
  const data = fs.mkdtempSync(path.join(scratch, "defaults-"));
  const port = 8942, base = "http://127.0.0.1:" + port, key = "landing-defaults-only";
  const server = spawn(process.execPath, ["src/server/server.js"], {
    cwd: root, windowsHide: true,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, ADMIN_USER: "admin", ADMIN_PASS: key,
      APP_URL: base, SHOPIFY_SYNC: "false", SHOPIFY_ACCESS_TOKEN: "", DOUBLETICK_API_KEY: "",
      OUTREACH_WA_KEY: "", RAZORPAY_KEY_SECRET: "", META_CAPI_TOKEN: "", LITESTREAM_BUCKET: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (b) => { log += b; });
  server.stderr.on("data", (b) => { log += b; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const count = (html, needle) => html.split(needle).length - 1;
  try {
    for (let i = 0; i < 150; i++) {
      if (server.exitCode !== null) throw new Error("server exited: " + log.slice(-1500));
      try { if ((await fetch(base + "/admin/login")).status === 200) break; } catch {}
      await sleep(100);
    }

    // 1 + 3: every code page in PAGES
    const P = pagesTable();
    const seen = new Set();
    let checked = 0;
    for (const [route, file] of Object.entries(P)) {
      if (typeof file !== "string" || !file.endsWith(".html") || seen.has(file)) continue;
      seen.add(file);
      const r = await fetch(base + route);
      if (r.status !== 200) continue;                       // a route that redirects is not a page
      const html = await r.text();
      if (!/<html|<body/i.test(html)) continue;
      const skipped = SKIP.test(file + " " + route);
      const heat = count(html, "/js/heat.js"), rec = count(html, "/js/replay.js");
      if (skipped) {
        assert.equal(heat + rec, 0, route + " (" + file + ") must NOT carry the recorder or tap tracker");
      } else {
        assert.equal(heat, 1, route + " (" + file + ") must carry heat.js exactly once, has " + heat);
        assert.equal(rec, 1, route + " (" + file + ") must carry replay.js exactly once, has " + rec);
        checked++;
      }
    }
    // the Nutriherbs product pages this copy started from stay gone (they used to be routes here)
    for (const route of ["/ashwagold-10g", "/ashwagold-classic", "/shiprocket", "/secure", "/secure-dark", "/ashwagold-magic",
      "/shilajit-resin", "/new", "/light", "/testo-test", "/Glutathione", "/glutathione-2", "/glutathione-classic",
      "/glutathione-glow", "/titanik-horse-gold", "/ohyes-tablets", "/order", "/thank-you-cod", "/thank-you-prepaid",
      "/privacy-policy", "/shipping-returns", "/light.html", "/titanik.html"]) {
      const r = await fetch(base + route, { redirect: "manual" });
      assert.equal(r.status, 404, route + " must be gone, got " + r.status);
    }
    // legal pages the Meta landing-page review expects, linked from both landing pages' footers
    for (const route of ["/privacy", "/terms", "/do-not-sell", "/contact", "/data-privacy", "/partners", "/offers/auto-insurance", "/offers/credit-cards", "/offers/debt-relief", "/offers/auto-warranty", "/offers/home-improvement"]) {
      const r = await fetch(base + route);
      assert.equal(r.status, 200, route + " must be served, got " + r.status);
    }
    const home = await (await fetch(base + "/")).text();
    for (const route of ["/privacy", "/terms", "/do-not-sell", "/contact"]) assert.ok(home.includes('href="' + route + '"'), "home footer links " + route);
    const auto = await (await fetch(base + "/auto-insurance")).text();
    for (const route of ["/privacy", "/terms", "/do-not-sell", "/contact"]) assert.ok(auto.includes('href="' + route + '"'), "auto page footer links " + route);
    assert.equal(count(home, "/js/heat.js"), 1, "home page heat.js");
    assert.equal(count(home, "/js/replay.js"), 1, "home page replay.js");

    // 2: a builder page
    const mk = await fetch(base + "/api/admin/pages", {
      method: "POST", headers: { "X-Admin-Key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "ci-defaults", title: "CI defaults", status: "published",
        html: "<!DOCTYPE html><html><head><title>x</title></head><body><h1>Hello</h1></body></html>" }),
    });
    assert.ok(mk.ok, "builder page create " + mk.status);
    const bp = await fetch(base + "/p/ci-defaults");
    assert.equal(bp.status, 200, "builder page served");
    const bhtml = await bp.text();
    assert.equal(count(bhtml, "/js/heat.js"), 1, "builder page heat.js");
    assert.equal(count(bhtml, "/js/replay.js"), 1, "builder page replay.js");
    assert.ok(bhtml.includes('utm_content:q.get("utm_content")'), "builder tracker sends utm_content");
    assert.ok(bhtml.includes('utm_term:q.get("utm_term")'), "builder tracker sends utm_term");
    assert.ok(bhtml.includes('localStorage.setItem("nh_sid"'), "builder tracker uses the shared nh_sid");

    // 4: the heat map preview blocks every outgoing request
    for (const u of ["/?nh_heatmap=1", "/p/ci-defaults?nh_heatmap=1"]) {
      const r = await fetch(base + u);
      const csp = r.headers.get("content-security-policy") || "";
      assert.ok(csp.includes("connect-src 'none'"), u + " must block outgoing requests, got: " + csp);
    }
    for (const u of ["/", "/p/ci-defaults"]) {
      const r = await fetch(base + u);
      assert.equal(r.headers.get("content-security-policy"), null, u + " must not carry the preview policy normally");
    }
  } finally {
    server.kill();
  }
});
