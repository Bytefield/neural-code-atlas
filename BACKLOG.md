# Backlog

Gaps found during development that are out of scope for the change that surfaced them.

## Resolved

### AC3 and AC5 test-runner timing (2026-12-04)

Found while verifying `fix/ask-scope-flows`. Both fail on a clean `HEAD` (5608737), so they are independent of that change. Measured on WSL over `/mnt/c`, 3 runs on a clean copy of `HEAD`:

| Test | Clean `HEAD` | Cause |
|------|--------------|-------|
| `AC3 cache hit re-scan is fast` | failed 2 of 3 runs (e.g. 1054 ms vs a 1000 ms limit) | Hard timing threshold; file I/O over `/mnt/c` is slow and noisy |
| `AC5 MCP server (tools/list + nca_insights)` | failed 3 of 3 runs ("Expected ≥2 MCP response lines, got 0") | Fixed 3 s window is shorter than MCP server startup in this environment |

The historical AC5 diagnosis above was incomplete. A reproduction against the real MCP server showed that the synchronous test workload blocks the parent event loop, so the 500 ms send callback and 3 s assertion callback can execute before stdout is handled. Increasing the response window alone does not address that scheduling defect.

AC3 now checks zero warm parses, stable persisted IDs/hashes and changed-source invalidation. Cold and warm wall/scanner times remain diagnostic output. A measured unchanged scan took 1,007–1,047 ms including process startup while its scanner took 25–27 ms with zero reparses.

AC5 runs after synchronous tests and waits for response IDs through initialize, tools/list, nca_ask and nca_insights. It requires a real fixture symbol and usage row, checks clean EOF shutdown and rejects protocol errors, premature exit or deadline expiry. An isolated fixture database makes it independent of other test mutations. The deadline force-terminates a nonresponsive child.

Focused positive and negative controls passed. Two full WSL runs completed with 241/241 passing, including an isolated copy of the final code and tests. Logs for this increment are in the local evidence directory `C:/Users/jesus/AppData/Local/Temp/nca-ac3-ac5-20261204`.

## Open

### Cap or rank flows for hub symbols in `nca_ask`

`getFlowsForSymbols()` removes the global flow dump, but a match on a symbol that sits in many flows still returns all of them under `[F]`. In this repo's own DB, `search` appears in 31 of 49 flows and `getAllFlows` in 31 of 49.

Deliberately left out of `fix/ask-scope-flows` (scoping only, no new ranking). To do: cap the number of flows per response and/or rank them (for example by position of the matched symbol in the chain, or by flow length). Revisit when ranking work is planned; the Phase 1 label comes from the request and is not recorded anywhere else in this repo.

Also not measured: the replay classifier only flags flow dumps on no-match queries, so noise from flows attached to direct hits is untracked.
