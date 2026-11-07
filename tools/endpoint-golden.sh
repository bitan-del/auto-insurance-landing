#!/usr/bin/env bash
# =============================================================================
# GOLDEN-OUTPUT HARNESS FOR ANY ADMIN JSON ENDPOINT
#
# analytics-golden.sh does this for /api/admin/analytics with a query matrix wired
# in. The same need keeps coming up for every other endpoint that is about to be
# rewritten for speed -- /api/admin/pnl, /forecast, /deliverability -- and each of
# those reports NUMBERS, so the failure mode is never a crash, it is a figure that
# quietly moves. Same discipline, parameterised:
#
#   ./tools/endpoint-golden.sh capture forecast /api/admin/forecast
#   ...change the query...
#   ./tools/endpoint-golden.sh compare  forecast /api/admin/forecast
#
# Queries come from a file (one query string per line, blank lines ignored):
#   NH_QUERIES=tools/golden-queries/forecast.txt
# With no file it uses a default day/range matrix that suits date-windowed reports.
#
# Requires a running server and admin creds:
#   NH_BASE  default http://127.0.0.1:4598
#   NH_USER / NH_PASS
#   NH_GOLDEN_DIR  default ./.golden
#
# Wall-clock fields are stripped before comparing (they change between any two
# calls). Everything else must be byte-identical.
# =============================================================================
set -uo pipefail

MODE="${1:-}"; TAG="${2:-}"; PATH_Q="${3:-}"
[ -z "$MODE" ] || [ -z "$TAG" ] || [ -z "$PATH_Q" ] && {
  echo "usage: $0 {capture|compare} <tag> <endpoint-path>"; echo "  e.g. $0 capture forecast /api/admin/forecast"; exit 2; }

BASE="${NH_BASE:-http://127.0.0.1:4598}"
USER="${NH_USER:-admin}"
PASS="${NH_PASS:-change-this-password}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIR="${NH_GOLDEN_DIR:-$ROOT/.golden}/$TAG"
COOKIE="${NH_GOLDEN_DIR:-$ROOT/.golden}/.cookie"
mkdir -p "$DIR"

code=$(curl -s -m 20 -c "$COOKIE" -X POST "$BASE/admin/login" \
  -H "Content-Type: application/json" -d "{\"user\":\"$USER\",\"pass\":\"$PASS\"}" \
  -o /dev/null -w "%{http_code}")
[ "$code" = "200" ] || { echo "login failed (HTTP $code) — is $BASE up, NH_USER/NH_PASS right?"; exit 1; }

# Default matrix: day presets plus the range shapes that historically broke things --
# a custom range, a single inclusive day, an INVERTED range (must not 500) and an
# out-of-bounds day count (must clamp).
default_queries() {
  for d in 1 7 30 90 180 366; do echo "days=$d"; done
  echo "from=2026-07-01&to=2026-08-05"
  echo "from=2026-08-05&to=2026-08-05"
  echo "from=2026-08-05&to=2026-01-01"
  echo "days=99999"
  echo ""
}
queries() {
  if [ -n "${NH_QUERIES:-}" ] && [ -f "$NH_QUERIES" ]; then grep -v '^[[:space:]]*#' "$NH_QUERIES"; else default_queries; fi
}

# Volatile fields only. Each one is a clock or live state, never computed output —
# anything added here weakens the test.
#
# NH_IGNORE adds more, comma-separated, and exists for one specific honest reason: some reports
# carry figures over a ROLLING window anchored to now (forecast's revenue7d / ordersDay, and the
# goal maths derived from them). Those legitimately change minute to minute, so a baseline taken
# 20 minutes earlier "differs" and the harness cries wolf — which is worse than useless, because
# the next real diff gets waved away too. Fields listed here are NOT verified by this tool; verify
# them by running the OLD and NEW code seconds apart and diffing those instead. Every name added
# is a hole in the check, so keep the list short and say why in the commit.
# Normalisation lives in tools/golden-normalise.js. It is Node, not an inline python3
# heredoc, because python3 being absent did not fail loudly -- it wrote 0-byte captures
# that compared clean against anything and reported ALL IDENTICAL. See that file.
slug() { echo "${1:-_root}" | tr -c 'a-zA-Z0-9=&%_.-' '_'; }

same=0; diff_n=0; missing=0; n=0
while read -r q; do
  f="$DIR/$(slug "$q")"
  url="$BASE$PATH_Q"; [ -n "$q" ] && url="$url?$q"
  http=$(curl -s -m 300 -b "$COOKIE" -o "$f.raw" -w "%{http_code}" "$url")
  node "$(dirname "$0")/golden-normalise.js" --extra uptimeSec,at < "$f.raw" > "$f.new"; rm -f "$f.raw"
  if [ "$MODE" = "capture" ]; then
    mv "$f.new" "$f.json"; echo "$http" > "$f.status"; n=$((n+1))
    printf "  captured %-30s HTTP %s  %s bytes\n" "${q:-<none>}" "$http" "$(wc -c < "$f.json" | tr -d ' ')"
  else
    [ -f "$f.json" ] || { echo "  MISSING baseline for ${q:-<none>}"; missing=$((missing+1)); rm -f "$f.new"; continue; }
    want=$(cat "$f.status" 2>/dev/null || echo "?")
    if [ "$http" != "$want" ]; then
      echo "  STATUS CHANGED  ${q:-<none>} : was $want now $http"; diff_n=$((diff_n+1))
    elif cmp -s "$f.json" "$f.new"; then same=$((same+1)); rm -f "$f.new"
    else
      echo "  ***** DIFFERS *****  ${q:-<none>}"
      diff -u "$f.json" "$f.new" | head -25 | sed 's/^/      /'; diff_n=$((diff_n+1))
    fi
  fi
done < <(queries)

if [ "$MODE" = "capture" ]; then echo "captured $n responses into $DIR"; exit 0; fi
echo
echo "identical: $same   differing: $diff_n   missing: $missing"
[ "$diff_n" -eq 0 ] && [ "$missing" -eq 0 ] && { echo "ALL IDENTICAL — safe to proceed"; exit 0; }
echo "NOT SAFE — the change moved output. Fix before committing."
exit 1
