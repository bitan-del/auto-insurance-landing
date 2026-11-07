# Analytics verifiers

`tools/analytics-golden.sh` proves a change did NOT alter the payload. These four prove the payload
is RIGHT — which is the harder half, and the half you need whenever a number is supposed to move.

They were written while migrating `/api/admin/analytics` off whole-table loads onto the daily
rollups. Each one caught something.

| script | what it checks | why it exists |
|---|---|---|
| `verify-dims.js <db>` | the rollup dims against the raw rows | the `traffic` and `domain` dims must sum EXACTLY to `visit_daily.visits` on every (day, page) — both are total functions of a visit row, so any dropped or double-counted row shows up here |
| `verify-visitside.js <db> <base> <user> <pass>` | `sectionAttention`, `domains`, `aiVisits`, page/seoGeo invariants | recomputes each from `visits` with plain SQL, no rollups and no server code |
| `verify-orderside.js <db> <base> <user> <pass>` | `ordersQuality`, `shopifySync`, `saidYes`, `siteTotals`, `prev`, dupes | every predicate spelled out in SQL rather than calling the `nh_*` UDF under test |
| `verify-recovered.js <db> <base> <user> <pass>` | `abandoned`, `recovered`, `recoveryRate` | replays the ORIGINAL JS algorithm unbounded over raw rows |
| `which-fields.js <.golden/<tag>>` | which JSON PATHS differ across a golden run | "31 responses differ" is not a finding; this turns it into a per-field list you can classify |

## Three rules these encode the hard way

1. **A golden diff is useless where a number is EXPECTED to change.** A 3.5x under-count in
   `recovered` sat inside a window where the 50,000-row cap was biting, so "differs" read as the
   uncapping doing its job. Only `verify-recovered.js` exposed it.

2. **A verifier written from your own reading of the code confirms your reading, not the code.** The
   first version of that replay agreed with the broken SQL, because both came from the same
   misreading of `recoveredSeen.add(k)` — it fires only ON A MATCH, so a phone whose newest
   abandoned row has no later completion is retried on the next-newest. Copy the control flow line by
   line, not the gist.

3. **SQLite is three-valued and JS is not.** `1 AND NULL` is NULL, and `NOT NULL` is falsy in a
   WHERE — so a hand-written paraphrase of `isPendingRecovery` silently dropped 469 rows and failed
   the endpoint on every window. Wrap composite predicates in `COALESCE(..., 0)`. The endpoint itself
   is immune (its predicates are UDFs returning 0/1); paraphrases in these scripts are not.

## Prove they can fail

Every one of these was checked by deliberately breaking the code and confirming the failure was
BOTH detected and correctly localised — e.g. making the `section` dim's metric count visitors instead
of summing seconds failed exactly the 12 metric checks and no visitor check. Do that again after
changing one. A verifier nobody has seen fail is a verifier nobody should trust.

## Rig

    node -e 'const{DatabaseSync}=require("node:sqlite");
             new DatabaseSync(SEED,{readOnly:true}).exec("VACUUM INTO \x27DST\x27")'
    node tools/analytics-fixture.js DST
    DATA_DIR=$(dirname DST) PORT=4596 node src/server/server.js &
    # wait for "[rollup] backfill ... remaining 0" — an unbuilt day reads as ZERO, not as an error
    node tools/analytics-verify/verify-dims.js DST

The SEED is `tools/analytics-seed.js`. `tools/analytics-fixture.js` ENRICHES a seed, it does not
create one, so the order is seed -> VACUUM INTO -> fixture -> boot -> wait for backfill -> capture.

⚠️ **SEED AT THE RIGHT SCALE OR THE PROFILE LIES.** This endpoint's cost tracks rows in the WINDOW,
not the lead count. Production served **112,989 visits in a 30-day window**; a 68k-visit seed spread
over 205 days puts only ~10k in that window, and `days=30` then answers in **0.54s against 20.6s on
production** -- fast enough to look healthy and to make you "optimise" whatever the small fixture
happened to rank first. Read the real number off the funnel's Landed count and match it:

    node tools/analytics-seed.js SEED --visits 772000 --leads 60000 --days 205 --end 2026-08-24

Leads barely matter by comparison (production is ~33k against 772k visits), but the PHONE POOL does:
the abandoned/recovered CTEs join leads to leads on `nh_digits10(phone)`, so a seed with unique
phones gives that join no fan-out and understates it.

⚠️ Rolling up 205 days at this scale takes MINUTES, and an unbuilt day reads as ZERO rather than as
an error -- so a baseline captured too early is quietly wrong. Wait for `remaining 0`.
