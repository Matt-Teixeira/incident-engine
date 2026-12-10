# Codex handoff — Phase 7: classifier re-sync + wider classification text

## 1. What this app is

`incident-engine` is a deterministic error→incident pipeline over `util.app_run_logs.warn_error_logs`.
It materializes events (L0, `incidents.error_events`), aggregates them per `(fingerprint, entity)`
(`incidents.incidents`), assesses each with a pure rules function, and auto-closes incidents. It writes
only the `incidents` schema. See `CLAUDE.md`, `docs/error-taxonomy.md`, and
`docs/incidents-schema.md`.

**Already released** (`f4edb61`, 2026-12-10 15:46:12Z), so this is a post-release review: a finding
means a fix on `DEV` and a new release.

## 2. Scope of this review

Branch `DEV`, range `dac429b..HEAD`, **excluding `250af75`** (the release guard in `build-release.sh`
and `test/build-release.test.js`, ported by another session and checked in the orchestrator's
closeout). Files:

- `utils/classify/connection_regex.js` — **verbatim** copy of data_acquisition DEV_docker `aba17f8`
  `util/tools/connection_regex.js` (first synced at `d8dc0ad`, then re-synced for `slow_pull`). Do not review its content as engine code. Review only that the
  engine consumes it correctly.
- `domain/classify.js` — new `classifyEvent` (eventText → note.stderr → note.stdout fallback).
- `jobs/materialize/flatten.js` — uses `classifyEvent`; the fingerprint is untouched.
- `domain/assessor/rules.js` — `RETIRED` (`host_key_new`), the R2 special case retired (`hanging_exec`
  via R6), the `host_key_unknown` action, and `RULES_VERSION` 3.
- `domain/assessor/contract.js`, `utils/db/queries/incidents.js` — comments only.
- `integration/reclassify_dryrun.js` — new, READ ONLY live sizing script.
- `test/classify.test.js`, `test/assessor-rules.test.js`, `test/flatten.test.js`.
- Docs: `docs/error-taxonomy.md`, `markdown/PHASE_LOG.md`, `markdown/PROMPTS.md`,
  `prompts/prompt_7_classifier_resync_wider_text.txt`.

Out of scope: the two-layer classifier design (Phase 6); the fingerprint formula; hhm_rpp_philips's
ambiguous texts.

Follow-up commits (in scope; reasoning in PHASE_LOG Phase 7 "Follow-up" sections):

- `95c841f` — `tunnel_not_found` → low via the engine-only `secondary_symptom` flag
  (`utils/classify/engine_regexes.js`) and rule R4b in `domain/assessor/rules.js` (`RULES_VERSION` 4).
  Check that R4b cannot catch any other category and that it runs before R5 without changing R5 for
  the rest.
- `2ed7881` + `f4edb61` — the *degraded success* (`slow_pull`: `successful_acquisition` AND
  `error_type` `connection`). R4 rates it low instead of info (`RULES_VERSION` 5). Owner decision
  (a): such incidents skip the `auto_recovery` close and resolve only as `stale`. Files:
  `domain/assessor/rules.js` (`isDegradedSuccess`, `successClosesIncident`), `domain/state.js`
  (new fact `success_closes`), `jobs/assess/state.js` (passes it),
  `utils/db/queries/recovery.js` (`SELECT_STATE_FACTS_SQL` reads `category`, `category_source`),
  `test/state.test.js`.
- `347557a`, `982e226` — docs only (CLAUDE.md status and classifier source; Phase 7 marked
  released).

## 3. How to run / verify

```bash
docker run --rm -v "$PWD":/w -w /w node:lts npm test                    # 263/263
RUN_USER=<you> docker compose run --rm app node integration/reclassify_dryrun.js   # READ ONLY
cmp utils/classify/connection_regex.js ~/apps/data_acquisition/util/tools/connection_regex.js
```

## 4. Hard constraints — try to falsify

- **Fingerprint stability**: `FP_VERSION` stays 1. `eventText` and `normalize` are unchanged, so no
  event's fingerprint may change. Does anything in the new path feed stderr/stdout into the hash?
- **Strictly additive classification**: for every event whose `eventText` is recognized,
  `classifyEvent(event) === classify(eventText(event))`. Find a counterexample.
- **Determinism / purity**: `classifyEvent` and `assess` stay pure.
- **Mirror verbatim**: the mirror is byte-identical to the source (sha256 pinned in the test).
- **Write isolation**: the dry run must be unable to write (READ ONLY transaction).
- **Option (a) scope**: only a classifier-sourced degraded success may skip the recovery close.
  `rsync_partial`, `file_missing_partial` and `permission_denied_partial` must still auto-close;
  an oracle-sourced or retired category must keep the ordinary close. Find a row that escapes
  either way.

## 5. Known weak spots — please scrutinize

1. **Mixed-category groups.** The aggregate refreshes `category` from the newest representative, which
   assumes a `(fingerprint, entity)` group holds one category. Classification now reads text the
   fingerprint does not hash. Live: 0/562 groups are mixed, but nothing prevents it in future: an
   empty-eventText exec WARN whose stderr alternates between a recognized and an unrecognized shape
   would flip the incident's category, and so its severity. Is leaving the refresh unchanged acceptable?
2. **`hanging_exec` via R6**: a ≥22-entity timeout wave is now high (it was always medium). Is the
   "transient transport fault — retry-eligible" reason honest for a hung exec?
3. **`RETIRED` precedence**: it overrides even `category_source = 'classifier'`. Is assessing a stored
   retired category as `unknown` correct, rather than the R3 default?
4. **Dry-run simulation fidelity**: it reproduces the aggregate's representative order (ts, run_id,
   event_ord) in JS and does not re-run oracle corroboration. Does the `run_id` string comparison match
   Postgres uuid ordering? (Both use lowercase hex; check.)
5. stdout precedence after stderr: is there a producer where stdout carries the root cause and stderr
   carries a misleading, recognized symptom?
6. **`success_closes` default**: `domain/state.js` disables the recovery close only on an explicit
   `false`; absent keeps the old behaviour. Is that the right failure direction if the job ever
   fails to pass it?
7. **A `slow_pull` incident never auto-closes on success.** Each new slow pull restarts the 7-day stale
   clock, so a permanently slow link stays open indefinitely. That is the intent, but check that
   re-open after a stale close (`recurring`) still works for it.
8. **Stale category on the state step**: the state step reads the stored `category`, which the
   aggregate refreshes from the newest event. Can a group holding both a `slow_pull` and a failure
   event (same fingerprint) exist? (The `SLOW PULL` text is in `note.message`, so it should
   fingerprint apart from the wrapper's failure events. Verify.)

## 6. Intentionally deferred

- Backfill of stored rows (declined by the owner; sized in PHASE_LOG).
- Option (b): stale-only close for all partial-success categories (not chosen by the owner).
- `sample_message` is `''` for empty-eventText incidents (operators see no text). It could fall back to
  stderr, but that is a schema-adjacent display change for a later phase.

## 7. Output format

Per finding: severity (high / medium / low), `path:line`, what and why, suggested fix. Priority:
fingerprint stability, then additivity, then lifecycle (option (a) scope), then assessor agreement,
then dry-run fidelity. Prefer fewer,
high-confidence findings.
