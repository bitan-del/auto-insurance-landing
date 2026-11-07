#!/usr/bin/env node
/* abandoned / recovered / recoveryRate, checked by REPLAYING THE ORIGINAL JS ALGORITHM against the
 * raw rows with no 50,000-row cap anywhere.
 *
 * This is the check that caught a 3.5x under-count the golden harness structurally could not: at 90
 * days these numbers were expected to move (the cap was biting), so "differs" looked like the
 * uncapping working. The only way to know the new value is right is to compute what the OLD algorithm
 * would have said if it had seen every row.
 *
 * ⚠️ The replay must copy the original's control flow exactly, including the subtlety that
 * recoveredSeen.add(k) happens ONLY on a match — so a phone whose newest abandoned row has no later
 * completion is retried on its next-newest row. Getting that wrong is precisely the bug, and a replay
 * that reproduces the bug agrees with the bug.
 *
 * Usage: node verify-recovered.js <db> <base> <user> <pass>
 */
const { DatabaseSync } = require("node:sqlite");
const [dbPath, base, user, pass] = process.argv.slice(2);
const db = new DatabaseSync(dbPath, { readOnly: true });

const IST = 5.5 * 3600000;
const istDay = (t) => (t ? new Date(Date.parse(t) + IST).toISOString().slice(0, 10) : "");
const istMid = (d) => Date.parse(d + "T00:00:00.000Z") - IST;
const pk = (p) => String(p || "").replace(/\D/g, "").slice(-10);

let ok = 0, bad = 0;
const check = (n, got, want) => {
  const same = JSON.stringify(got) === JSON.stringify(want);
  same ? ok++ : bad++;
  console.log(`  ${same ? "PASS" : "FAIL"}  ${n}${same ? "" : `   served ${JSON.stringify(got)}  replay ${JSON.stringify(want)}`}`);
};

// every lead, newest-updated first — the order qLeadsSince returns, minus the cap
const all = db.prepare(`SELECT status, phone, created_at, updated_at, amount
                          FROM leads ORDER BY updated_at DESC`).all();
const completed = all.filter((r) => r.status === "completed" && r.phone);
const completedPhoneDay = new Set(completed.map((r) => {
  const k = pk(r.phone); return k ? k + "|" + istDay(r.created_at) : "";
}).filter(Boolean));
const byPhone = {};
for (const o of completed) { const k = pk(o.phone); if (k) (byPhone[k] = byPhone[k] || []).push(o); }

function replay(from, to) {
  const abandoned = all.filter((r) => r.status !== "completed" && r.phone
    && r.created_at >= from && r.created_at < to
    && !completedPhoneDay.has(pk(r.phone) + "|" + istDay(r.created_at)));
  const seen = new Set();
  let rev = 0;
  for (const a of abandoned) {
    const k = pk(a.phone);
    if (!k || seen.has(k)) continue;                       // ONLY skips already-RECOVERED phones
    const hits = (byPhone[k] || []).filter((o) => o.created_at >= a.created_at);
    if (!hits.length) continue;                            // no match: k stays a candidate
    seen.add(k);
    rev += hits.slice().sort((x, y) => (x.created_at < y.created_at ? -1 : 1))[0].amount || 0;
  }
  const phones = new Set(abandoned.map((a) => pk(a.phone)).filter(Boolean));
  return {
    abandoned: abandoned.length, recovered: seen.size, revenue: rev,
    rate: phones.size ? Math.round((seen.size / phones.size) * 1000) / 10 : 0,
  };
}

(async () => {
  const lg = await fetch(base + "/admin/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user, pass }),
  });
  const cookie = (lg.headers.getSetCookie() || []).map((c) => c.split(";")[0]).join("; ");
  for (const days of [1, 7, 30, 90]) {
    const j = await (await fetch(`${base}/api/admin/analytics?days=${days}`, { headers: { cookie } })).json();
    const endDay = istDay(new Date().toISOString());
    const startDay = istDay(new Date(istMid(endDay) - (days - 1) * 86400000).toISOString());
    const r = replay(new Date(istMid(startDay)).toISOString(), new Date(istMid(endDay) + 86400000).toISOString());
    console.log(`\n=== days=${days} ===`);
    check("totals.abandoned", j.totals.abandoned, r.abandoned);
    check("totals.recovered", j.totals.recovered, r.recovered);
    check("totals.recoveredRevenue", j.totals.recoveredRevenue, r.revenue);
    check("totals.recoveryRate", j.totals.recoveryRate, r.rate);
    // the drill-down list must agree with the count it opens from (capped at 500)
    const l = await (await fetch(`${base}/api/admin/analytics?days=${days}&segUsers=recovered`, { headers: { cookie } })).json();
    check("segments.recovered list length", (l.segments.recovered.users || []).length, Math.min(500, r.recovered));
    const dup = new Set((l.segments.recovered.users || []).map((u) => pk(u.phone)));
    check("recovered list is one row per phone", dup.size, (l.segments.recovered.users || []).length);
  }
  console.log(`\n${bad ? "FAIL" : "PASS"} ${ok}/${ok + bad} checks\n`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
