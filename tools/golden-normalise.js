#!/usr/bin/env node
/* Normaliser for the golden harnesses: stdin JSON -> stdout canonical JSON.
 *
 * Was an inline `python3 -c` heredoc in analytics-golden.sh and endpoint-golden.sh. That is a
 * hidden dependency in a repo whose whole premise is zero dependencies and a bundled Node --
 * and on a machine without python3 it does not fail loudly, it writes ZERO BYTES for every
 * query and then reports "captured 31 responses". A baseline of 31 empty files compares clean
 * against anything, so the harness prints ALL IDENTICAL while proving nothing whatsoever.
 * Found exactly that way, on Windows, one command after capturing a "baseline". Node already
 * has to be present to run the server, so use Node.
 *
 * Keys are sorted at every level, so key ORDER can never surface as a diff -- only values can.
 *
 * VOLATILE KEYS are dropped recursively: clocks and live state, never computed output. Every
 * entry is a hole in the check, so each needs a reason.
 *   generatedAt / now / startedAt / fetchedAt   wall clocks; differ between any two calls
 *   live                                        "online in the last 60s"; changes by itself
 *   --extra uptimeSec,at                        endpoint-golden.sh only, which covers /diag-ish
 *                                               payloads carrying a process clock and row stamps
 *   NH_IGNORE=a,b                               caller-supplied, for figures over a ROLLING
 *                                               window anchored to now (forecast's revenue7d,
 *                                               ordersDay and the goal maths derived from them).
 *                                               Those change minute to minute, so a slightly old
 *                                               baseline would cry wolf and train you to wave the
 *                                               next REAL diff away. Fields named here are NOT
 *                                               verified -- check them by running old and new
 *                                               code seconds apart and diffing that instead.
 *
 * Exits 0 on unparseable input and prints a marker plus a slice of the body: a 500 returning
 * HTML has to show up as a DIFF in the comparison, not as a crashed harness that skips the file.
 */
"use strict";
const fs = require("fs");

const BASE = ["generatedAt", "now", "startedAt", "fetchedAt", "live"];

const argv = process.argv.slice(2);
const extraArg = (() => {
  const i = argv.indexOf("--extra");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : "";
})();
const split = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);

const DROP = new Set([...BASE, ...split(extraArg), ...split(process.env.NH_IGNORE)]);

const strip = (o) => {
  if (Array.isArray(o)) return o.map(strip);
  if (o && typeof o === "object") {
    const out = {};
    for (const k of Object.keys(o).sort()) {
      if (DROP.has(k)) continue;
      out[k] = strip(o[k]);
    }
    return out;
  }
  return o;
};

let raw = "";
try {
  raw = fs.readFileSync(0, "utf8");
} catch (e) {
  console.log("UNREADABLE: " + (e && e.message));
  process.exit(0);
}
let d;
try {
  d = JSON.parse(raw);
} catch (e) {
  // "UNPARSEABLE" alone does not tell you it was an HTML 502, so keep a slice of the body
  console.log("UNPARSEABLE: " + (e && e.message) + "\n" + raw.slice(0, 400));
  process.exit(0);
}
console.log(JSON.stringify(strip(d), null, 1));
