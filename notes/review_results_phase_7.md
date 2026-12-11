# Phase 7 Review Results — round 1 (Codex)

Reviewed range `dac429b..HEAD` (excluding `250af75`) after release `f4edb61`. Codex verified
263/263, a byte-identical mirror at `aba17f8`, an unchanged fingerprint text, and
strict additivity of `classifyEvent`. It did not run the live dry run.

## 1. Medium — a newer unclassified event can erase a recognized category · FIXED

`utils/db/queries/incidents.js`: the aggregate took `category` from the newest event in a
`(fingerprint, entity)` group. Since Phase 7 classification also reads `note.stderr` /
`note.stdout`, which the fingerprint does not hash, so one group can hold e.g. a
`credentials` event and a newer `unknown` one. The newer one then turned a high
`credentials` incident into a medium `unknown` with no evidence the credential issue
cleared. (This was weak spot 1 in the handoff; live exposure was 0/562 groups.)

Fix (no schema change):
- New `verdict` CTE: the newest **recognized** event per group in the batch. The batch's
  `category` / `error_type` come from it when it exists, otherwise from the newest event
  (`unknown`, which the oracle may corroborate as before).
- `CATEGORY_REFRESH` guards the category trio on conflict. A newer batch refreshes it
  unless the batch has no recognized verdict and the stored category is recognized. A
  recognized verdict always replaces a stored unrecognized/oracle category, whatever the
  order. `sample_*`, `func` and timestamps still follow the newest event.
- Residual, documented in the SQL: two DIFFERENT recognized categories arriving out of
  time order can leave incremental aggregation on the older verdict where a full rebuild
  picks the newer. Exact convergence would need the verdict's sort key stored on the
  incident (a schema change). Live: 0 groups mixed after reclassification.
- Verified:
  - unit landmarks in `test/sql-modules-load.test.js` (+4);
  - EXPLAIN of the statement in a READ ONLY transaction against the live schema;
  - new `integration/category_verdict.js`, which runs the real upsert on synthetic
    events in an always-rolled-back transaction: 6 scenarios × full vs incremental,
    25/25 PASS, no synthetic rows left.

## 2. Medium — `slow_pull` is also emitted from the failure path · FIXED UPSTREAM (data_acquisition `a18d574`)

> **Update 2026-12-10:** the orchestrator confirmed this at data_acquisition `e7b307f` and has
> asked data_acquisition to take option 1: emit `slow_pull` only on the success path, with no
> classifier or message change. **Nothing to change in incident-engine.**
>
> **Released 2026-12-10 21:02:41Z** as data_acquisition `a18d574` ("slow_pull: warn only on
> a successful pull"; all five wrappers plus `util/slow_pull.js`). Verified: the release
> `.env` has `RELEASE_SHA=a18d574`, and the mirror is still byte-identical (the commit did
> not touch `connection_regex.js`). No real slow pull has fired since (the slowest used 13%
> of its limit), so the success-only path is unit-tested upstream but not yet seen live.

Confirmed at data_acquisition `aba17f8`: all five exec wrappers call `logSlowPull` from
both the success path and the `catch` path when the command did not time out
(`exec-list_dirs.js:195-199`, `exec-hhm_data_grab.js:246`, `exec-remote_rsync.js:120`,
`exec-phil_cv_data_grab.js:247`, `jobs/mmb/read/exec-rsync.js:131`). `util/slow_pull.js`
documents this ("success, or a non-timeout exit"). The message is the same either way,
and the production entry flags `successful_acquisition: true`. So the engine reads a
failed near-limit run as a degraded success: low, "data was acquired", closed only as
stale. The engine cannot tell the two apart from the text.

Impact here is bounded: the failed run also logs its own failure event, which becomes its
own incident and carries the severity. The `slow_pull` incident's "data was acquired"
reason is false for that run.

The fix belongs in data_acquisition: emit `slow_pull` only on the success path, or give
the catch path a distinct message (its own category, `successful_acquisition` false). The
engine needs no change for the first option; the second needs a mirror re-sync plus a
rule check. The decision is with the owner / data_acquisition.

## 3. Medium — the dry run skipped rows the mirror update could move · FIXED

`integration/reclassify_dryrun.js` re-classified only `unknown` / `host_key_new` rows, on
the assumption of strict additivity. Additivity holds for `classifyEvent` against the
SAME mirror, not across a mirror update. The severity tally also skipped incidents whose
category did not change.

Fix: every stored `raw_event` is re-classified (~50 MB live). Severity is tallied over
every incident and labels rules-only changes. The incident simulation now follows the
new verdict rule (finding 1).

Re-run 2026-12-10 20:25Z (READ ONLY, 107,338 events, 620 incidents):
- **Events:** 10,418 would change. The rows the old script skipped added nothing: the only
  recognized → other moves are `host_key_new` → `rsync_partial` (6) and →
  `rsync_io_timeout` (1).
- **Incidents:** 83 would change (29 open), all dormant.
- **Severity:** 79 would change, none of them rules-only.
- **Mixed groups:** 0 after reclassification (3 today).

The Phase 7 sizing in PHASE_LOG stands. The backfill stays declined.

## 4. Low — millisecond truncation in the dry run's event order · FIXED

The event time is now selected as microseconds since epoch (bigint as text, compared as
BigInt), and `run_id` as canonical uuid text. Codex confirmed the string order matches
PostgreSQL's uuid order.

## Validation

- `npm test` (node:lts): 267/267.
- `integration/category_verdict.js`: PASS (rolled back).
- `integration/reclassify_dryrun.js`: ran READ ONLY, numbers above.
- Not run: `integration/rep_determinism.js` (it TRUNCATEs `incidents.incidents` inside a
  rolled-back transaction and blocks the cron for its duration). The sample /
  representative logic it checks is unchanged; category convergence is covered by
  `category_verdict.js`.
