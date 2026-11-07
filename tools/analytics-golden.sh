#!/usr/bin/env bash
# =============================================================================
# GOLDEN-OUTPUT HARNESS for /api/admin/analytics
#
# The analytics endpoint is being converted from "pull whole tables into JS and
# aggregate there" to "aggregate in SQL". That is a rewrite of ~770 lines that
# produce ~40 different numbers, and the failure mode is NOT a crash — it is a
# number that quietly changes. Revenue that drops 3%, a funnel step that loses
# a row, a source that vanishes on a page filter. Nobody notices for a week.
#
# So: capture every response BEFORE the change, and after each step assert the
# bytes are identical. Not "looks right" — identical.
#
#   ./tools/analytics-golden.sh capture baseline    # before touching anything
#   ...refactor one slice...
#   ./tools/analytics-golden.sh compare baseline    # must print ALL IDENTICAL
#
# Requires: a running server (default 127.0.0.1:4598) and admin creds in the
# environment. Reads only — it never writes to the database.
#   NH_BASE   default http://127.0.0.1:4598
#   NH_USER / NH_PASS   admin login for that instance
#
# `generatedAt` and the live-visitor block are stripped before comparing: they
# are wall-clock and change between any two calls. Everything else must match.
# =============================================================================
set -uo pipefail

BASE="${NH_BASE:-http://127.0.0.1:4598}"
USER="${NH_USER:-admin}"
PASS="${NH_PASS:-change-this-password}"
DIR="${NH_GOLDEN_DIR:-$(cd "$(dirname "$0")/.." && pwd)/.golden}"
MODE="${1:-}"; TAG="${2:-baseline}"
OUT="$DIR/$TAG"
COOKIE="$DIR/.cookie"

[ -z "$MODE" ] && { echo "usage: $0 {capture|compare} [tag]"; exit 2; }
mkdir -p "$OUT"

login() {
  curl -s -m 20 -c "$COOKIE" -X POST "$BASE/admin/login" \
    -H "Content-Type: application/json" \
    -d "{\"user\":\"$USER\",\"pass\":\"$PASS\"}" -o /dev/null -w "%{http_code}"
}

# The query matrix. Every shape the dashboard can ask for, because the bugs hide
# in the combinations: a page filter narrows the visit set, a custom range moves
# the IST day boundary, segUsers changes the payload shape.
queries() {
  for d in 1 2 3 7 14 30 60 90; do echo "days=$d"; done
  echo "from=2026-08-01&to=2026-08-05"
  echo "from=2026-07-01&to=2026-08-05"
  echo "from=2026-08-05&to=2026-08-05"          # single day, inclusive
  echo "from=2026-08-05&to=2026-01-01"          # inverted — must not 500
  echo "days=999"                                # out of range — must clamp
  echo "days=30&page=%2F"
  echo "days=30&page=%2Fashwagold-10g"
  echo "days=30&page=%2Ftitanik-horse-gold"
  echo "days=30&page=all"
  echo "days=7&page=main%3A*"                    # storefront prefix
  for s in cod prepaid halffilled recovered cpr dakiya meta google osother ostotal saidyes saidno all; do
    echo "days=7&segUsers=$s"
  done
}

# Volatile fields, stripped both sides. Anything added here weakens the test, so
# each one needs a reason: these are clocks and live state, not computed output.
# Normalisation lives in tools/golden-normalise.js. It is Node, not an inline python3
# heredoc, because python3 being absent did not fail loudly -- it wrote 0-byte captures
# that compared clean against anything and reported ALL IDENTICAL. See that file.

slug() { echo "$1" | tr -c 'a-zA-Z0-9=&%_.-' '_' ; }

code=$(login)
[ "$code" = "200" ] || { echo "login failed (HTTP $code) — is $BASE up, and are NH_USER/NH_PASS right?"; exit 1; }

if [ "$MODE" = "capture" ]; then
  n=0
  while read -r q; do
    [ -z "$q" ] && continue
    f="$OUT/$(slug "$q").json"
    http=$(curl -s -m 300 -b "$COOKIE" -o "$f.raw" -w "%{http_code}" "$BASE/api/admin/analytics?$q")
    node "$(dirname "$0")/golden-normalise.js" < "$f.raw" > "$f"
    rm -f "$f.raw"
    echo "$http" > "$f.status"
    n=$((n+1))
    printf "  captured %-38s HTTP %s  %s bytes\n" "$q" "$http" "$(wc -c < "$f" | tr -d ' ')"
  done < <(queries)
  echo "captured $n responses into $OUT"
  exit 0
fi

if [ "$MODE" = "compare" ]; then
  [ -d "$OUT" ] || { echo "no baseline at $OUT — run: $0 capture $TAG"; exit 1; }
  same=0; diff_n=0; missing=0
  while read -r q; do
    [ -z "$q" ] && continue
    f="$OUT/$(slug "$q").json"
    [ -f "$f" ] || { echo "  MISSING baseline for $q"; missing=$((missing+1)); continue; }
    http=$(curl -s -m 300 -b "$COOKIE" -o "$f.now.raw" -w "%{http_code}" "$BASE/api/admin/analytics?$q")
    node "$(dirname "$0")/golden-normalise.js" < "$f.now.raw" > "$f.now"
    rm -f "$f.now.raw"
    want=$(cat "$f.status" 2>/dev/null || echo "?")
    if [ "$http" != "$want" ]; then
      echo "  STATUS CHANGED  $q : was $want now $http"; diff_n=$((diff_n+1))
    elif cmp -s "$f" "$f.now"; then
      same=$((same+1)); rm -f "$f.now"
    else
      echo "  ***** DIFFERS *****  $q"
      diff -u "$f" "$f.now" | head -25 | sed 's/^/      /'
      diff_n=$((diff_n+1))
    fi
  done < <(queries)
  echo
  echo "identical: $same   differing: $diff_n   missing: $missing"
  [ "$diff_n" -eq 0 ] && [ "$missing" -eq 0 ] && echo "ALL IDENTICAL — safe to proceed" && exit 0
  echo "NOT SAFE — the refactor changed output. Fix before committing."
  exit 1
fi

echo "unknown mode: $MODE"; exit 2
