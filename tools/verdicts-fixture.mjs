/* Ad verdict rules (src/server/ad-verdicts.js) — run in CI. Pure functions, every rule pinned by a case,
   including the edge cases that would otherwise produce a wrong call: shallow scans, a single missing scan,
   repeated IDs, unreadable dates, tiny samples. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAdIds, parseStart, cleanScan, competitorVerdict, wilson, ownVerdicts, pctOf } from "../src/server/ad-verdicts.js";

const D = (d) => "2026-11-" + String(d).padStart(2, "0") + "T06:00:00.000Z";
const scansOf = (days, n = 100) => days.map((d) => ({ at: D(d), n: typeof n === "function" ? n(d) : n }));
const pts = (o) => new Map(Object.entries(o).map(([d, r]) => [D(Number(d)), typeof r === "object" ? r : { rank: r, dup: 1 }]));

test("parseAdIds: links, bare IDs, dedupe, junk", () => {
  assert.deepEqual(parseAdIds("https://www.facebook.com/ads/library/?id=1234567890123456 and 9876543210987654, again ?id=1234567890123456"), ["1234567890123456", "9876543210987654"]);
  assert.deepEqual(parseAdIds("call 555-1234, zip 30318"), [], "short numbers are not ad IDs");
  assert.deepEqual(parseAdIds(""), []);
});

test("parseStart: the date formats the Ad Library shows", () => {
  assert.equal(new Date(parseStart("1 Sep 2026")).toISOString().slice(0, 10), "2026-09-01");
  assert.equal(new Date(parseStart("Sep 1, 2026")).toISOString().slice(0, 10), "2026-09-01");
  assert.equal(new Date(parseStart("September 1, 2026")).toISOString().slice(0, 10), "2026-09-01");
  assert.equal(parseStart("31 Feb 2026"), null, "impossible dates are refused");
  assert.equal(parseStart("soon"), null); assert.equal(parseStart(""), null); assert.equal(parseStart("1 Jan 1970"), null);
});

test("cleanScan: drops rows without an ID, keeps the first of a repeat, renumbers ranks", () => {
  const { ads, issues } = cleanScan([{ id: "111111111", rank: 3 }, { id: "x", rank: 1 }, { id: "222222222", rank: 2 }, { id: "111111111", rank: 9 }]);
  assert.deepEqual(ads.map((a) => [a.id, a.rank]), [["222222222", 1], ["111111111", 2]]);
  assert.equal(issues.length, 2);
});

test("competitor verdicts", () => {
  // 1 scan, new ad -> TOO EARLY, never a guess
  let v = competitorVerdict({ scans: scansOf([1]), points: pts({ 1: 3 }), liveDays: 5 });
  assert.equal(v.verdict, "TOO EARLY"); assert.equal(v.confidence, "—");
  // 1 scan, running 45 days, top 40% -> LIKELY WORKING, low confidence
  v = competitorVerdict({ scans: scansOf([1]), points: pts({ 1: 3 }), liveDays: 45 });
  assert.equal(v.verdict, "LIKELY WORKING"); assert.equal(v.confidence, "Low");
  // 8 scans over 14 days, always top 40% -> WORKING, high confidence
  const days8 = [1, 3, 5, 7, 9, 11, 13, 15];
  v = competitorVerdict({ scans: scansOf(days8), points: pts(Object.fromEntries(days8.map((d) => [d, 5]))), liveDays: 60 });
  assert.equal(v.verdict, "WORKING"); assert.equal(v.confidence, "High"); assert.equal(v.stats.topShare, 100);
  // climbs from #80 to #5 over a week -> GAINING
  v = competitorVerdict({ scans: scansOf([1, 4, 8]), points: pts({ 1: 80, 4: 40, 8: 5 }) });
  assert.equal(v.verdict, "GAINING"); assert.ok(v.stats.move > 60);
  // drops from #5 to #70 -> FADING
  v = competitorVerdict({ scans: scansOf([1, 4, 8]), points: pts({ 1: 5, 4: 30, 8: 70 }) });
  assert.equal(v.verdict, "FADING");
  // missing from two deep scans after being ranked -> GONE
  v = competitorVerdict({ scans: scansOf([1, 4, 8]), points: pts({ 1: 10 }) });
  assert.equal(v.verdict, "GONE");
  // missing once -> NOT CHECKED (one more scan decides)
  v = competitorVerdict({ scans: scansOf([1, 4]), points: pts({ 1: 10 }) });
  assert.equal(v.verdict, "NOT CHECKED");
  // missing, but the later scans only read 20 ads and it was #50 -> NOT CHECKED, never GONE
  v = competitorVerdict({ scans: scansOf([1, 4, 8], (d) => (d === 1 ? 100 : 20)), points: pts({ 1: 50 }) });
  assert.equal(v.verdict, "NOT CHECKED"); assert.ok(v.evidence.some((e) => /scan deeper/.test(e)));
  // in every scan but mid-table -> STEADY
  v = competitorVerdict({ scans: scansOf([1, 4, 8]), points: pts({ 1: 55, 4: 56, 8: 54 }) });
  assert.equal(v.verdict, "STEADY");
  // copies change shows in the evidence
  v = competitorVerdict({ scans: scansOf([1, 8]), points: pts({ 1: { rank: 5, dup: 1 }, 8: { rank: 4, dup: 6 } }), liveDays: 20 });
  assert.ok(v.evidence.some((e) => e === "Copies live: 1 → 6"));
  // never seen
  assert.equal(competitorVerdict({ scans: scansOf([1]), points: pts({}) }).verdict, "NOT SEEN");
  assert.equal(pctOf(1, 100), 1); assert.equal(pctOf(100, 100), 0); assert.equal(pctOf(1, 1), 1);
});

test("own-ad verdicts need real evidence before SCALE or KILL", () => {
  const [lo, hi] = wilson(10, 100); assert.ok(lo > 0.05 && lo < 0.1 && hi > 0.1 && hi < 0.17);
  assert.deepEqual(wilson(0, 0), [0, 1]);
  const r = ownVerdicts([
    { key: "winner", clicks: 1000, leads: 200 },     // 20%
    { key: "loser", clicks: 1000, leads: 20 },       // 2%
    { key: "middle", clicks: 1000, leads: 90 },      // 9%
    { key: "tiny", clicks: 30, leads: 15 },          // 50% but 30 visits
  ], { minClicks: 100 });
  const by = Object.fromEntries(r.ads.map((a) => [a.key, a.verdict]));
  assert.equal(by.winner, "SCALE"); assert.equal(by.loser, "KILL"); assert.equal(by.tiny, "KEEP TESTING");
  assert.ok(["ITERATE", "KEEP"].includes(by.middle));
  assert.ok(r.ads.find((a) => a.key === "tiny").evidence.some((e) => /70 more visits/.test(e)));
  assert.equal(ownVerdicts([]).ads.length, 0);
});
