/* One header everywhere — run in CI. Every stand-alone admin page (Leads, Click-outs, Trending ads, Strategy)
   must carry exactly one copy of the shared panel header (src/server/panel-header.js), with its own menu item as
   the black pill, and the headers must be identical apart from which item is current. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

test("every admin page wears the same panel header", { timeout: 60000 }, async () => {
  const scratch = path.resolve(root, "..", "attribution-tests");
  fs.mkdirSync(scratch, { recursive: true });
  const data = fs.mkdtempSync(path.join(scratch, "header-"));
  const port = 8953, base = "http://127.0.0.1:" + port, key = "header-fixture-only";
  const server = spawn(process.execPath, ["src/server/server.js"], {
    cwd: root, windowsHide: true,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, ADMIN_USER: "admin", ADMIN_PASS: key, APP_URL: base, META_CAPI_TOKEN: "", LITESTREAM_BUCKET: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = ""; server.stdout.on("data", (b) => { log += b; }); server.stderr.on("data", (b) => { log += b; });
  try {
    for (let i = 0; i < 150; i++) {
      if (server.exitCode !== null) throw new Error("server exited: " + log.slice(-1500));
      try { if ((await fetch(base + "/admin/login")).status === 200) break; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    const pages = { leads: ["/admin/leads", "Leads"], clicks: ["/admin/clicks", "Click-outs"], trends: ["/admin/trends", "Trending ads"], strategy: ["/admin/strategy", "Strategy"] };
    const headers = {};
    for (const [k, [url, label]] of Object.entries(pages)) {
      const r = await fetch(base + url, { headers: { "X-Admin-Key": key }, redirect: "manual" });
      assert.equal(r.status, 200, url);
      const html = await r.text();
      assert.equal(html.split('<header class="fxh">').length - 1, 1, url + ": exactly one panel header");
      assert.ok(!/<header>|Back to panel/.test(html), url + ": no old header left");
      assert.ok(html.includes('class="on" aria-current="page">' + label + "</a>"), url + ": its own item is current");
      assert.equal((html.match(/aria-current="page"/g) || []).length, 1, url + ": only one current item");
      for (const t of ["Home", "Leads", "Click-outs", "Trending ads", "Strategy", "Insights", "Manage", "Old store tools", "Sign out", "/admin#tab=settings", "/admin#tab=pnl"])
        assert.ok(html.includes(t), url + ": header has " + t);
      headers[k] = html.slice(html.indexOf('<header class="fxh">'), html.indexOf("</header>", html.indexOf('<header class="fxh">'))).replace(' class="on" aria-current="page"', "");
    }
    const vals = Object.values(headers);
    for (const h of vals) assert.equal(h, vals[0], "headers identical apart from the current item");
    // the main panel opens a section from /admin#tab=<name>
    const adm = await (await fetch(base + "/admin", { headers: { "X-Admin-Key": key } })).text();
    assert.ok(adm.includes("function tabDeepLink()"), "panel understands #tab= links");
  } finally { server.kill(); }
});
