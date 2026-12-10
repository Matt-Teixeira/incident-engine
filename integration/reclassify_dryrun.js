// integration/reclassify_dryrun.js — LIVE DB, READ-ONLY dry run (not discovered
// by `node --test`). Run in the app container:
//   RUN_USER=<you> docker compose run --rm app node integration/reclassify_dryrun.js
//
// WHAT IT ANSWERS (Phase 7, item 3 of the orchestrator brief): if the stored
// incidents.error_events rows were re-classified under the CURRENT classifier
// (the re-synced production mirror + engine layer + classifyEvent's wider text:
// eventText → note.stderr → note.stdout), what would change, and how much?
//
//   1. events: how many stored rows would change error_category, from what to
//      what, by producer; the input is the stored raw_event, which is exactly
//      what flatten classified (NUL-sanitized), so the result is what a fresh
//      materialize would write.
//   2. fingerprints: how many (fingerprint, entity) groups would hold MORE THAN
//      ONE category (the aggregate's newest-representative refresh is only
//      unambiguous for single-category groups; see utils/db/queries/incidents.js).
//   3. incidents: simulating the aggregate's category choice — the newest
//      RECOGNIZED event of the group by (COALESCE(dt, inserted_at), run_id,
//      event_ord), the rule since the Phase 7 Codex review — how many incidents
//      would change category / category_source, split by state, and how many of
//      those would converge ANYWAY without a backfill (a newer event arrives) vs
//      stay as they are (dormant). Severity is tallied SEPARATELY over every
//      incident, so a change driven only by the current rules (not by a new
//      category) is counted too.
//
// IT WRITES NOTHING. The whole run is one READ ONLY transaction; any write
// would fail at the database. A backfill of stored rows is the OWNER's
// decision (CLAUDE.md working agreement) — this script only sizes it.
//
// LIMITS OF THE SEVERITY SIMULATION: the dossier is rebuilt from the stored
// incident row (type, entity_count over incidents) with the simulated
// category; an incident with no recognized event keeps its stored
// oracle-sourced category (the oracle corroboration is not re-run).
//
// Phase 7 Codex review fixes: EVERY stored raw_event is re-classified (the
// mirror update can move a previously recognized row, e.g. "sshpass: incorrect
// password" + "Broken pipe" was connection_reset and is now credentials), and
// the event order uses microsecond timestamps from SQL (a JS Date truncates to
// milliseconds, which can tie two events PostgreSQL orders).
"use strict";

const pgp = require("pg-promise");
const db = require("../utils/db/pg-pool");
const { classifyEvent } = require("../domain/classify");
const { assess } = require("../domain/assessor/rules");

const READ_ONLY = new pgp.txMode.TransactionMode({ readOnly: true });
// "Still receiving events" for the convergence projection: seen within a day.
const ACTIVE_WITHIN_MS = 24 * 3600 * 1000;

const inc = (map, key, n = 1) => map.set(key, (map.get(key) || 0) + n);
const table = (title, map, limit = 40) => {
  console.log(`\n## ${title}`);
  const rows = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
  for (const [k, v] of rows) console.log(`${String(v).padStart(8)}  ${k}`);
  if (map.size > limit) console.log(`   … ${map.size - limit} more`);
};

async function main() {
  await db.tx({ mode: READ_ONLY }, async (t) => {
    // Every event, with its raw_event (all of them: ~50 MB live, 2026-12-10).
    // ts_us = microseconds since epoch as TEXT (pg returns bigint as a string),
    // compared as BigInt — the aggregate's own precision.
    const events = await t.any(`
      SELECT fingerprint, entity, src_app_name, func, error_category,
             (extract(epoch FROM COALESCE(dt, inserted_at)) * 1000000)::bigint::text AS ts_us,
             run_id::text AS run_id, event_ord, raw_event
      FROM incidents.error_events`);
    for (const e of events) e.ts_us = BigInt(e.ts_us);
    const incidents = await t.any(`
      SELECT id, fingerprint, entity, category, category_source, type, state,
             severity, last_seen
      FROM incidents.incidents`);
    const nowRow = await t.one(`SELECT now() AS now`);
    const now = new Date(nowRow.now).getTime();

    // ---- 1. events --------------------------------------------------------
    const transitions = new Map();
    const byProducer = new Map();
    const changedEntities = new Set();
    let changed = 0;
    let stillUnknown = 0;
    let unknownBefore = 0;
    for (const e of events) {
      e.new_category = classifyEvent(e.raw_event || {}).error_category;
      e.raw_event = null; // free it: only the categories are needed below
      if (e.error_category === "unknown") unknownBefore++;
      if (e.new_category !== e.error_category) {
        changed++;
        changedEntities.add(e.entity);
        inc(transitions, `${e.error_category} → ${e.new_category}`);
        inc(byProducer, `${e.src_app_name} / ${e.func} → ${e.new_category}`);
      } else if (e.new_category === "unknown") {
        stillUnknown++;
      }
    }
    console.log(`# reclassify dry run — ${new Date(now).toISOString()} (READ ONLY)`);
    console.log(`events total:                 ${events.length}`);
    console.log(`events 'unknown' today:       ${unknownBefore}`);
    console.log(`events that would change:     ${changed} (across ${changedEntities.size} entities)`);
    console.log(`events still 'unknown':       ${stillUnknown}`);
    table("event transitions (old → new)", transitions);
    table("changed events by producer / func → new category", byProducer);

    // ---- 2. mixed-category (fingerprint, entity) groups --------------------
    // the aggregate's total order: ts DESC, run_id DESC, event_ord DESC
    // (canonical lowercase uuid text orders like PostgreSQL's uuid type)
    const newer = (e, r) =>
      !r ||
      e.ts_us > r.ts_us ||
      (e.ts_us === r.ts_us && (e.run_id > r.run_id || (e.run_id === r.run_id && e.event_ord > r.event_ord)));
    const groups = new Map(); // key → { before:Set, after:Set, verdict }
    for (const e of events) {
      const key = `${e.fingerprint}|${e.entity}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { before: new Set(), after: new Set(), verdict: null }));
      g.before.add(e.error_category);
      g.after.add(e.new_category);
      // the newest RECOGNIZED event after re-classification: the aggregate's
      // category source (utils/db/queries/incidents.js verdict CTE)
      if (e.new_category !== "unknown" && newer(e, g.verdict)) g.verdict = e;
    }
    let mixedBefore = 0;
    let mixedAfter = 0;
    let mixedAfterWithUnknown = 0;
    const mixedShapes = new Map();
    for (const g of groups.values()) {
      if (g.before.size > 1) mixedBefore++;
      if (g.after.size > 1) {
        mixedAfter++;
        if (g.after.has("unknown")) mixedAfterWithUnknown++;
        inc(mixedShapes, [...g.after].sort().join(" + "));
      }
    }
    // The same question at FINGERPRINT grain (the grain earlier phases quoted —
    // e.g. Phase 4's "9 live mixed-category fingerprints").
    const fpCats = { before: new Map(), after: new Map() };
    for (const e of events) {
      for (const [when, cat] of [["before", e.error_category], ["after", e.new_category]]) {
        if (!fpCats[when].has(e.fingerprint)) fpCats[when].set(e.fingerprint, new Set());
        fpCats[when].get(e.fingerprint).add(cat);
      }
    }
    const mixedFp = (m) => [...m.values()].filter((s) => s.size > 1).length;
    console.log(`\nfingerprints: ${fpCats.before.size}; mixed-category today: ${mixedFp(fpCats.before)}; after: ${mixedFp(fpCats.after)}`);
    console.log(`(fingerprint, entity) groups: ${groups.size}`);
    console.log(`mixed-category groups today:  ${mixedBefore}`);
    console.log(`mixed-category groups after:  ${mixedAfter} (${mixedAfterWithUnknown} of them include 'unknown')`);
    table("mixed-category shapes after", mixedShapes, 20);

    // ---- 3. incidents -------------------------------------------------------
    const entityCount = new Map();
    for (const i of incidents) inc(entityCount, i.fingerprint);
    const catChange = new Map();
    const sevChange = new Map();
    let sevChanged = 0;
    let sevChangedSameCategory = 0;
    const byState = new Map();
    let incChanged = 0;
    let openChanged = 0;
    let converge = 0;
    let dormant = 0;
    let noL0 = 0;
    let droppedToUnknown = 0;
    for (const i of incidents) {
      const g = groups.get(`${i.fingerprint}|${i.entity}`);
      if (!g) {
        noL0++;
        continue;
      }
      // A recognized event → its category, from the classifier. None: the
      // group is all 'unknown' — an oracle-sourced stored category stands
      // (corroboration is not re-run); anything else becomes 'unknown'
      // (counted: the oracle MAY corroborate it, not simulated).
      let newCategory = "unknown";
      let newSource = "classifier";
      if (g.verdict) {
        newCategory = g.verdict.new_category;
      } else if (i.category_source === "oracle") {
        newCategory = i.category;
        newSource = i.category_source;
      } else if (i.category !== "unknown") {
        droppedToUnknown++;
      }
      const state = i.state || "(null)";
      const categoryChanged = newCategory !== i.category || newSource !== i.category_source;
      const res = await assess({
        category: newCategory,
        category_source: newSource,
        type: i.type,
        entity_count: entityCount.get(i.fingerprint),
      });
      if (res.severity !== i.severity) {
        sevChanged++;
        if (!categoryChanged) sevChangedSameCategory++;
        inc(sevChange, `${i.severity} → ${res.severity}  (${state})${categoryChanged ? "" : "  [rules only]"}`);
      }
      if (!categoryChanged) continue;
      incChanged++;
      inc(byState, state);
      if (state === "open") openChanged++;
      inc(catChange, `${i.category} [${i.category_source}] → ${newCategory} [${newSource}]  (${state})`);
      if (now - new Date(i.last_seen).getTime() <= ACTIVE_WITHIN_MS) converge++;
      else dormant++;
    }
    console.log(`\nincidents total:              ${incidents.length}`);
    console.log(`incidents with no L0 events:  ${noL0}`);
    console.log(`incidents that would change:  ${incChanged} (open: ${openChanged})`);
    console.log(`  … still receiving events (last_seen < 24h; converge WITHOUT a backfill on next event): ${converge}`);
    console.log(`  … dormant (keep the old category unless backfilled):                                ${dormant}`);
    console.log(`  … of the changed, no recognized event left → unknown (oracle corroboration not simulated): ${droppedToUnknown}`);
    console.log(`incidents whose severity would change: ${sevChanged} (${sevChangedSameCategory} with the SAME category — rules only)`);
    table("changed incidents by state", byState);
    table("incident category transitions", catChange);
    table("incident severity transitions (simulated assess)", sevChange);
  });
}

main()
  .catch((error) => {
    console.error("reclassify_dryrun FAILED:", error.message);
    process.exitCode = 1;
  })
  .finally(() => db.$pool.end());
