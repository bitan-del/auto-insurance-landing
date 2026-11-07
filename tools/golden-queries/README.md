# Golden query matrices and ignore lists

`endpoint-golden.sh` uses a default day/range matrix. Override per endpoint with
`NH_QUERIES=<file>` (one query string per line, `#` comments allowed).

`NH_IGNORE=<comma,separated,keys>` drops fields from the comparison. Only for figures
over a ROLLING window anchored to *now*, which change minute to minute and would
otherwise make a slightly-old baseline "differ".

Known ignore lists — copy these when running the harness:

    # /api/admin/forecast
    NH_IGNORE=revenue7d,ordersDay,daysToGoal,ordersToGoal,profitPerDay

`revenue7d` and `ordersDay` are last-7-days rolling figures; `daysToGoal`,
`ordersToGoal` and `profitPerDay` are derived from them. They move whenever an order
falls out of the trailing window, which on real data is minutes, not seconds -- so a
70-second re-run will NOT reveal the drift and is not a valid way to check. Compare
the OLD and NEW code seconds apart instead. They are NOT covered by the harness — verify
them by running the old and new code seconds apart and diffing those payloads.
Everything else in forecast (including all of `sinceInception`, the costs block and
the daily series) IS covered.
