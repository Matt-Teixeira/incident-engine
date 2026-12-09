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
//   3. incidents: simulating the aggregate's representative choice (newest by
//      COALESCE(dt, inserted_at), run_id, event_ord), how many incidents would
//      change category / category_source / severity, split by state, and how
//      many of those would converge ANYWAY without a backfill (a newer event
//      arrives and the refresh rewrites category) vs stay as they are (dormant).
//
// IT WRITES NOTHING. The whole run is one READ ONLY transaction; any write
// would fail at the database. A backfill of stored rows is the OWNER's
// decision (CLAUDE.md working agreement) — this script only sizes it.
//
// LIMITS OF THE SEVERITY SIMULATION: the dossier is rebuilt from the stored
// incident row (type, entity_count over incidents) with the simulated
// category; an incident whose simulated category is still 'unknown' keeps its
// stored category/category_source (the oracle corroboration is not re-run).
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
    // Every event: the stored category plus what the representative choice needs.
    // raw_event is fetched ONLY where re-classification could change something:
    // classifyEvent is strictly additive (a recognized eventText keeps its
    // category, unit-enforced), so only 'unknown' rows and rows carrying a
    // category the mirror no longer emits can move.
    const events = await t.any(`
      SELECT fingerprint, entity, src_app_name, func, error_category,
             COALESCE(dt, inserted_at) AS ts, run_id, event_ord,
             CASE WHEN error_category = 'unknown' OR error_category = 'host_key_new'
                  THEN raw_event END AS raw_event
      FROM incidents.error_events`);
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
      e.new_category = e.error_category;
      if (e.raw_event) {
        e.new_category = classifyEvent(e.raw_event).error_category;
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
    }
    console.log(`# reclassify dry run — ${new Date(now).toISOString()} (READ ONLY)`);
    console.log(`events total:                 ${events.length}`);
    console.log(`events 'unknown' today:       ${unknownBefore}`);
    console.log(`events that would change:     ${changed} (across ${changedEntities.size} entities)`);
    console.log(`events still 'unknown':       ${stillUnknown}`);
    table("event transitions (old → new)", transitions);
    table("changed events by producer / func → new category", byProducer);

    // ---- 2. mixed-category (fingerprint, entity) groups --------------------
    const groups = new Map(); // key → { before:Set, after:Set, rep }
    for (const e of events) {
      const key = `${e.fingerprint}|${e.entity}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { before: new Set(), after: new Set(), rep: null }));
      g.before.add(e.error_category);
      g.after.add(e.new_category);
      // the aggregate's representative: ts DESC, run_id DESC, event_ord DESC
      const r = g.rep;
      if (
        !r ||
        e.ts > r.ts ||
        (+e.ts === +r.ts && (e.run_id > r.run_id || (e.run_id === r.run_id && e.event_ord > r.event_ord)))
      ) {
        g.rep = e;
      }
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
      const repNew = g.rep.new_category;
      // Representative unknown before AND after: nothing new is learned, the
      // stored (possibly oracle-corroborated) row stands. Representative that
      // DROPS to unknown (a retired category, e.g. host_key_new): the refresh
      // would write 'unknown' — the oracle MAY then corroborate it, which this
      // simulation does not re-run (counted separately below).
      let newCategory = repNew;
      let newSource = "classifier";
      if (repNew === "unknown" && g.rep.error_category === "unknown") {
        newCategory = i.category;
        newSource = i.category_source;
      } else if (repNew === "unknown") {
        droppedToUnknown++;
      }
      if (newCategory === i.category && newSource === i.category_source) continue;
      incChanged++;
      const state = i.state || "(null)";
      inc(byState, state);
      if (state === "open") openChanged++;
      inc(catChange, `${i.category} [${i.category_source}] → ${newCategory} [${newSource}]  (${state})`);
      const res = await assess({
        category: newCategory,
        category_source: newSource,
        type: i.type,
        entity_count: entityCount.get(i.fingerprint),
      });
      if (res.severity !== i.severity) inc(sevChange, `${i.severity} → ${res.severity}  (${state})`);
      if (now - new Date(i.last_seen).getTime() <= ACTIVE_WITHIN_MS) converge++;
      else dormant++;
    }
    console.log(`\nincidents total:              ${incidents.length}`);
    console.log(`incidents with no L0 events:  ${noL0}`);
    console.log(`incidents that would change:  ${incChanged} (open: ${openChanged})`);
    console.log(`  … still receiving events (last_seen < 24h; converge WITHOUT a backfill on next event): ${converge}`);
    console.log(`  … dormant (keep the old category unless backfilled):                                ${dormant}`);
    console.log(`  … of the changed, representative DROPS to unknown (oracle corroboration not simulated): ${droppedToUnknown}`);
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
