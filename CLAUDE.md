# CLAUDE.md — incident-engine

Orientation for an AI assistant (or new contributor) picking this project up cold.

> **On the fleet dev/release paradigm since 2026-08-26** (third app, after
> data_acquisition and monday). Conventions: `data_acquisition/docs/migration_CLAUDE.md`
> Part 1. Editable clone: `~/apps/incident-engine`; `/opt/apps/incident-engine` is
> release output produced ONLY by `build-release.sh`. Migration record:
> `markdown/PHASE_LOG.md` ("Infra — Migration to the fleet dev/release paradigm").

## What this project is

`incident-engine` is a **deterministic error→incident pipeline** for the cron-driven
data-pipeline apps under `/opt/apps` (the same suite `ops-dashboard` monitors). Those
apps ingest medical-imaging equipment telemetry (GE / Philips / Siemens modalities) and
log uniformly into `util.app_run_logs`. They already surface tens of thousands of
WARN/ERROR events per day, but there is **no aggregation, classification, or
assessment** — an operator sees a firehose, not a small set of distinct problems.

This app closes that gap. It reads the shared error stream, collapses it into
**incidents** (one per distinct problem, per affected equipment), classifies each with a
**deterministic** rules engine (no LLM), assesses severity/state, and auto-resolves
incidents when the underlying system recovers. It **owns** a new `incidents` schema and
writes only there.

**Status:** built and running in production on cron (Phases 0–7). The pipeline is
`node index.js run` = `materialize` (scan `warn_error_logs` → fingerprint + classify →
`incidents.error_events`) then `assess`, which runs aggregate (→ `incidents.incidents`, one
row per `(fingerprint, entity)`) → deterministic rules (severity) → the lifecycle state
machine (open / recurring / resolved via `auto_recovery` or `stale`). Current phase
status lives in `markdown/PROMPTS.md`; the history and the reasons behind it are in
`markdown/PHASE_LOG.md`. Work proceeds one small, reviewable **phase** at a time — see
`markdown/FLOW.md`.

## The single most important fact

The suite already logs in a **uniform, shared format** to PostgreSQL table
**`util.app_run_logs`** (`app_name`, `run_id`, `verbose_log`, `warn_error_logs`, both
`json`, `inserted_at`). This app reads **`warn_error_logs` only** (never `verbose_log` —
that column detoasts expensively) and needs **no changes to the other apps**. The full
contract is in `/opt/apps/ops-dashboard/docs/logging-schema.md`; **verify column types
against the live DB before relying on them.**

The deterministic classifier this app reuses is data_acquisition's
`util/tools/connection_regex.js` — an ordered, first-match-wins regex table mapping raw
error text to a stable `error_category`. The source of truth is the data_acquisition
**dev tree** (`~/apps/data_acquisition`, branch `DEV_docker`), not the `/opt` release
copy, which lags until data_acquisition is released. It is copied **verbatim** to
`utils/classify/connection_regex.js` (never edited; sha256 pinned in
`test/classify.test.js`). This app's own patterns live in
`utils/classify/engine_regexes.js`, consulted only when the copied table has no match.
The vocabulary is documented in `docs/error-taxonomy.md`.

## This app is a WRITER (unlike ops-dashboard)

`ops-dashboard` is strictly read-only. `incident-engine` is a **first-class pipeline
writer** — but a disciplined one:

- It **owns** the `incidents` schema and writes **only** there.
- It reads `util.app_run_logs` and `stats.acquisition_history` **read-only**.
- It self-logs its own runs into `util.app_run_logs` under `app_name = "incident-engine"`
  — the one write outside `incidents`, via the `util.incident_engine_self_log`
  check-option view, so the DB rejects any other `app_name`.
- It **never** writes `util`/`alert`/`stats` data, and connects as a dedicated
  least-privilege role `incident_engine_rw`, never a superuser.

See the **Write-Isolation Rule** and **Least-Privilege Rule** in
`markdown/ARCHITECTURE_PRINCIPLES.md`.

## Key docs (read in this order)

| Doc | What's in it |
|---|---|
| `markdown/FLOW.md` | **Start here.** The phase-based workflow loop |
| `markdown/ARCHITECTURE_PRINCIPLES.md` | Durable, non-negotiable rules for this app |
| `docs/error-taxonomy.md` | The deterministic classifier vocabulary (reused from `connection_regex.js`) |
| `docs/incidents-schema.md` | The `incidents` schema contract this app owns |
| `markdown/PROMPTS.md` | Phase roadmap + status |
| `markdown/PHASE_LOG.md` | Durable memory of what's been done and why |
| `/opt/apps/ops-dashboard/docs/logging-schema.md` | The shared `util.app_run_logs` data contract |
| `/opt/apps/ops-dashboard/docs/infra-conventions.md` | Suite house style (deploy/compose/DB) |

## Conventions this app follows (house style)

Mirror the **existing `data_acquisition` app**, not the in-progress `acquisition-v2`
rewrite:

- **Runtime:** Node.js, **CommonJS** (`require`/`module.exports`, no `"type": "module"`).
- **Logger:** reuse the suite's positional-array logger (`utils/logger/log.js`:
  `[addLogEvent, writeLogEvents, dbInsertLogEvents, makeAppRunLog, ...]`); self-log under
  `APP_NAME`.
- **DB:** `pg-promise` with env fallback chains (`process.env.PGHOST || process.env.PG_HOST`),
  SSL via `PG_SSLMODE`/`PG_SSL_PATH`. Writes via `pgp.helpers` ColumnSets (parameterized),
  never hand-rolled string SQL.
- **Image:** own image `incident-engine:${USER_ID}` (dev = your username, release = `svc`)
  built from `docker/Dockerfile` — node:lts + gosu, docker group + svc/dev users from
  no-default build ARGs, baked `docker/entrypoint.sh` (defaults `RUN_USER` to svc, repairs
  a root-owned log dir before dropping privileges). Deps are in-tree `node_modules` via
  `build.sh` (the `/opt/resources/node_mod_cache` mount is retired).
- **Logs:** container path is always `utils/logger/logs/`; the compose mount
  `${LOG_DIR:-./utils/logger/logs}` decides the host side — unset FAILS SAFE to the dev
  tree, the release copy points at `/opt/run-logs/incident-engine` via `#RELEASE:LOG_DIR`.
  Filename tag is `${USER_ID}`; `LOGGER_MODE` (`log`/`log_and_console`) gates console
  output. (`RUN_ENV`, `RUN_LOGS_DIR`, `LOGGER` are retired.)
- **Provenance:** `build-release.sh` stamps `RELEASE_SHA` and `RELEASE_AT` (UTC,
  `YYYY-MM-DDTHH:MM:SSZ`, for the orchestrator's release-drift view) into the deployed
  `.env` — never set either by hand; a dev `.env` has neither. Every boot logs
  `RELEASE_SHA` in the `env_note` (and on stdout), `dev-tree` when unset; `RELEASE_AT` is
  not logged. A scheduled run showing `dev-tree` means cron is running the wrong copy.
  Preflight warns when a release has `RELEASE_SHA` but no (or a malformed) `RELEASE_AT`.
- **DDL:** house style — `BIGSERIAL` PK, `TIMESTAMPTZ DEFAULT NOW()`, BRIN on time columns,
  **no table partitioning** (mirror `stats.acquisition_history`).
- **Dispatch:** `node index.js <job>` via a `switch` in `index.js`.
- **Deploy:** cron-**batch** one-shot in Docker on `pg_net` — **not** a long-running
  service. The editable clone lives at `~/apps/incident-engine`;
  `/opt/apps/incident-engine` is release output produced ONLY by `build-release.sh`
  (clean-tree guard, `#RELEASE:` overrides, `RELEASE_SHA` + `RELEASE_AT` stamp). Dev:
  `RUN_USER=<you> docker compose run --rm app node index.js <job>` from the clone.
  Production: same command from `/opt/apps/incident-engine` with `RUN_USER` omitted
  (entrypoint defaults to svc). See `markdown/DEPLOYMENT.md`.

## Working agreement

- **Determinism first.** Assessment is a **pure, deterministic, unit-tested** function
  behind a pluggable `assess(dossier)` interface. **No LLM dependency** now; an LLM is a
  future *advisory* implementation of the same signature — it never drives state.
- **Idempotent.** Every job is re-runnable (persistent watermark + `ON CONFLICT`) with no
  double-count.
- Confirm the live schema (`util.app_run_logs`, `stats.acquisition_history`) before writing
  query logic. `/opt/apps` is **not** a git repo at the top level; this `incident-engine`
  dir **is** its own repo. Only commit within this dir.
- Keep secrets (`.env`, passwords) out of docs and commits. `.env` stays gitignored.

## Development workflow

Phase-based and prompt-driven, identical in spirit to ops-dashboard:

- `markdown/FLOW.md` — the workflow loop and phase execution steps (**start here**)
- `markdown/ARCHITECTURE_PRINCIPLES.md` — durable rules
- `markdown/PROMPTS.md` — the phase roadmap and status
- `markdown/PHASE_LOG.md` — durable memory of what's been done and why
- `markdown/REVIEW_CHECKLIST.md` — the quality gate before any commit
- `markdown/ENVIRONMENT.md`, `markdown/DEPLOYMENT.md` — env rules + deploy runbook
- `prompts/prompt_X_*.txt` — the structured prompt for each phase
- `notes/` — review handoffs and findings

For what's next, check the open decisions ("Not decided") and the phase table in
`markdown/PROMPTS.md`, not this file.
