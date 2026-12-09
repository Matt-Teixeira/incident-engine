# Codex handoff — Phase 7: classifier re-sync + wider classification text

## 1. What this app is

`incident-engine` is a deterministic error→incident pipeline over `util.app_run_logs.warn_error_logs`.
It materializes events (L0, `incidents.error_events`), aggregates them per `(fingerprint, entity)`
(`incidents.incidents`), assesses each with a pure rules function, and auto-closes incidents. It writes
only the `incidents` schema. See `CLAUDE.md` (its status section is stale: Phases 1–6 are done),
`docs/error-taxonomy.md`, and `docs/incidents-schema.md`.

## 2. Scope of this review

Branch `DEV`, Phase 7 commits (see `git log`). Files:

- `utils/classify/connection_regex.js` — **verbatim** copy of data_acquisition DEV_docker `d8dc0ad`
  `util/tools/connection_regex.js`. Do not review its content as engine code. Review only that the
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

Follow-up commit (in scope): `tunnel_not_found` → low via the engine-only `secondary_symptom`
flag and rule R4b in `domain/assessor/rules.js` (`RULES_VERSION` 4). Check that R4b cannot catch
any other category, that it runs before R5 without changing R5 for the rest, and the reasoning
in PHASE_LOG Phase 7 "Follow-up".

## 3. How to run / verify

```bash
docker run --rm -v "$PWD":/w -w /w node:lts node --test                 # 226/226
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

## 6. Intentionally deferred

- Backfill of stored rows (declined by the owner; sized in PHASE_LOG).
- The CLAUDE.md status refresh; the release of both apps.
- `sample_message` is `''` for empty-eventText incidents (operators see no text). It could fall back to
  stderr, but that is a schema-adjacent display change for a later phase.

## 7. Output format

Per finding: severity (high / medium / low), `path:line`, what and why, suggested fix. Priority:
fingerprint stability, then additivity, then assessor agreement, then dry-run fidelity. Prefer fewer,
high-confidence findings.
