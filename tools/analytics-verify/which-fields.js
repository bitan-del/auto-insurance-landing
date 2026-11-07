#!/usr/bin/env node
/* Which JSON PATHS changed across the whole golden set, and by how much.
   "31 responses differ" is not a finding — it is a prompt to find out WHICH fields moved, so each
   one can be classified as intended (the uncapping) or as a bug. Array elements are collapsed to
   [] so the report is per-field, not per-row. */
const fs = require("fs"), path = require("path");
const dir = process.argv[2];
const paths = new Map();   // path -> {n, examples:[]}
const walk = (a, b, p) => {
  if (a === undefined && b === undefined) return;
  const ta = Array.isArray(a) ? "arr" : (a && typeof a === "object" ? "obj" : "val");
  const tb = Array.isArray(b) ? "arr" : (b && typeof b === "object" ? "obj" : "val");
  if (ta !== tb) return bump(p, a, b);
  if (ta === "obj") {
    for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) walk(a[k], b[k], p + "." + k);
    return;
  }
  if (ta === "arr") {
    if (a.length !== b.length) bump(p + ".length", a.length, b.length);
    for (let i = 0; i < Math.max(a.length, b.length); i++) walk(a[i], b[i], p + "[]");
    return;
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) bump(p, a, b);
};
const bump = (p, a, b) => {
  if (!paths.has(p)) paths.set(p, { n: 0, ex: [] });
  const e = paths.get(p); e.n++;
  if (e.ex.length < 2) e.ex.push(`${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
};
let files = 0;
for (const f of fs.readdirSync(dir)) {
  if (!f.endsWith(".json")) continue;
  const now = path.join(dir, f + ".now");
  if (!fs.existsSync(now)) continue;
  files++;
  try {
    walk(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")),
         JSON.parse(fs.readFileSync(now, "utf8")), "");
  } catch (e) { console.log("unparseable", f, e.message); }
}
console.log(`\ncompared ${files} differing responses\n`);
[...paths.entries()].sort((x, y) => y[1].n - x[1].n).forEach(([p, e]) => {
  console.log(`  ${String(e.n).padStart(4)}x  ${p}`);
  e.ex.forEach((s) => console.log(`         ${s.slice(0, 150)}`));
});
