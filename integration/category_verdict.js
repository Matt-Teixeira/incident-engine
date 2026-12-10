// integration/category_verdict.js — LIVE integration test for the aggregate's
// category rule (Phase 7 Codex review, medium finding): an incident's category
// comes from its newest RECOGNIZED event, and a newer 'unknown' event must not
// erase it. Run in the app container:
//   RUN_USER=<you> docker compose run --rm app node integration/category_verdict.js
//
// NON-DESTRUCTIVE: everything runs inside ONE transaction that is ALWAYS
// ROLLED BACK (the rep_determinism.js pattern). It inserts SYNTHETIC
// error_events rows only: entity '__cvtest__', fingerprints of the form
// 'cv000...N', inserted_at in 2099, so the aggregate windows it runs contain
// nothing else and nothing can collide with real incidents. system_id is NULL,
// so the oracle enrichment never fires. The rows are uncommitted, so the cron
// never sees them.
//
// Each scenario is aggregated twice — one full window, and incrementally in two
// windows — and both must land on the expected category and agree.
"use strict";

const db = require("../utils/db/pg-pool");
const { UPSERT_INCIDENTS_SQL } = require("../utils/db/queries/incidents");

const ROLLBACK_SENTINEL = "CATEGORY_VERDICT_ROLLBACK";
const ENTITY = "__cvtest__";
const W0 = new Date("2099-01-01T00:00:00Z");
const W1 = new Date("2099-01-02T00:00:00Z"); // batch 1: (W0, W1]
const W2 = new Date("2099-01-03T00:00:00Z"); // batch 2: (W1, W2]
const T = (min) => new Date(Date.UTC(2026, 11, 10, 12, min)); // event dt

const CAT = {
  credentials: ["credentials", "credentials"],
  max_retries: ["max_retries", "connection"],
  unknown: ["unknown", ""],
};

// [name, events: [category, dt-minute, batch], expected category]
const SCENARIOS = [
  ["recognized then newer unknown, one batch", [["credentials", 1, 1], ["unknown", 2, 1]], "credentials"],
  ["recognized then newer unknown, two batches", [["credentials", 1, 1], ["unknown", 2, 2]], "credentials"],
  ["unknown then newer recognized", [["unknown", 1, 1], ["credentials", 2, 2]], "credentials"],
  ["out of order: newer unknown first, older recognized later", [["unknown", 2, 1], ["credentials", 1, 2]], "credentials"],
  ["recognized then newer different recognized", [["credentials", 1, 1], ["max_retries", 2, 2]], "max_retries"],
  ["all unknown", [["unknown", 1, 1], ["unknown", 2, 2]], "unknown"],
];

async function main() {
  let failures = 0;
  const lines = [];
  const check = (cond, msg) => {
    lines.push(`${cond ? "PASS" : "FAIL"}: ${msg}`);
    if (!cond) failures++;
  };

  try {
    await db.tx("category-verdict", async (t) => {
      let ord = 0;
      for (const [s, [, events]] of SCENARIOS.entries()) {
        const fingerprint = `cv${String(s).padStart(38, "0")}`;
        for (const [category, minute, batch] of events) {
          const [error_category, error_type] = CAT[category];
          // one run per event: uuid ordering then follows the minute
          const run_id = `00000000-0000-4000-8000-${String(++ord).padStart(12, "0")}`;
          await t.none(
            `INSERT INTO incidents.error_events
               (run_id, event_ord, src_app_name, type, func, tag, err_msg, entity, fingerprint,
                fp_version, error_category, error_type, dt, inserted_at)
             VALUES ($1, 0, 'data_acquisition', 'WARN', 'cv_test', 'DETAILS', $2, $3, $4,
                     1, $5, $6, $7, $8)`,
            [run_id, `${category} @${minute}`, ENTITY, fingerprint, error_category, error_type,
             T(minute), batch === 1 ? new Date(W0.getTime() + 3600e3) : new Date(W1.getTime() + 3600e3)]
          );
        }
      }

      const snapshot = () =>
        t.any(
          `SELECT fingerprint, category, category_source, error_type, sample_message
           FROM incidents.incidents WHERE entity = $1 ORDER BY fingerprint`,
          [ENTITY]
        );

      // 1) full window
      await t.any(UPSERT_INCIDENTS_SQL, [W0, W2]);
      const full = await snapshot();
      await t.none("DELETE FROM incidents.incidents WHERE entity = $1", [ENTITY]);
      // 2) incremental: batch 1 then batch 2
      await t.any(UPSERT_INCIDENTS_SQL, [W0, W1]);
      await t.any(UPSERT_INCIDENTS_SQL, [W1, W2]);
      const incr = await snapshot();

      for (const [s, [name, events, expected]] of SCENARIOS.entries()) {
        const f = full[s];
        const i = incr[s];
        const newestMsg = (() => {
          const [c, m] = events.reduce((a, e) => (e[1] > a[1] ? e : a));
          return `${c} @${m}`;
        })();
        check(f?.category === expected && f?.category_source === "classifier",
          `${name}: full window → ${f?.category} [${f?.category_source}] (want ${expected})`);
        check(i?.category === expected && i?.category_source === "classifier",
          `${name}: incremental → ${i?.category} [${i?.category_source}] (want ${expected})`);
        check(f?.error_type === CAT[expected][1] && i?.error_type === CAT[expected][1],
          `${name}: error_type travels with the category (${f?.error_type} / ${i?.error_type})`);
        check(f?.sample_message === newestMsg && i?.sample_message === newestMsg,
          `${name}: sample stays the NEWEST event (${f?.sample_message} / ${i?.sample_message}, want ${newestMsg})`);
      }

      throw new Error(ROLLBACK_SENTINEL);
    });
  } catch (e) {
    if (e.message !== ROLLBACK_SENTINEL) throw e;
  }

  // the rollback left nothing behind
  const { n } = await db.one(
    `SELECT (SELECT count(*) FROM incidents.incidents WHERE entity = $1)
          + (SELECT count(*) FROM incidents.error_events WHERE entity = $1) AS n`,
    [ENTITY]
  );
  check(Number(n) === 0, `rollback left no synthetic rows (${n})`);

  await db.$pool.end();
  for (const l of lines) console.log(l);
  console.log(failures === 0 ? "\nCATEGORY VERDICT: PASS" : `\nCATEGORY VERDICT: FAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("category_verdict FAILED:", e.message);
  process.exit(1);
});
