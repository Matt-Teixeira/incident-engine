// domain/classify.js — thin deterministic wrapper over TWO ordered classifier
// layers (Phase 6):
//
//   1. the PRODUCTION table, copied verbatim from
//      /opt/apps/data_acquisition/util/tools/connection_regex.js — always
//      consulted first, never reordered, never filtered, never shadowed;
//   2. the ENGINE table (utils/classify/engine_regexes.js) — consulted ONLY
//      when the production table returns no match, so it can extend the
//      vocabulary but can never reinterpret a production decision.
//
// First match wins within each table (root-cause above symptom). 'unknown'
// only when BOTH layers miss (or there is no text). Still pure: same text →
// same result, forever. See docs/error-taxonomy.md for both vocabularies.
"use strict";

const {
  extractConnectionError,
  connection_regexes,
} = require("../utils/classify/connection_regex");
const { engine_regexes } = require("../utils/classify/engine_regexes");
const { eventText } = require("./fingerprint");

const UNKNOWN = Object.freeze({
  error_category: "unknown",
  error_type: "",
  manual_intervention: false,
  successful_acquisition: false,
});

// The matched table entry for one text, or null (both layers missed).
function match(text) {
  if (typeof text !== "string" || text === "") return null;
  // Production first — the engine layer exists only for texts production
  // does not recognize (the layering invariant; unit-enforced).
  return (
    extractConnectionError(text, connection_regexes) ||
    extractConnectionError(text, engine_regexes)
  );
}

const toResult = (m) =>
  m
    ? {
        error_category: m.error_category,
        error_type: m.error_type,
        manual_intervention: m.manual_intervention === true,
        successful_acquisition: m.successful_acquisition === true,
      }
    : { ...UNKNOWN };

function classify(text) {
  return toResult(match(text));
}

// ---------------------------------------------------------------------------
// classifyEvent — Phase 7: classify a whole event, not just its eventText.
//
// eventText (domain/fingerprint.js) is the FINGERPRINT text and is frozen at
// FP_VERSION 1. It ignores note.stderr / note.stdout, which is where the
// data_acquisition exec catch paths (read/exec-*.js, jobs/mmb/read/
// exec-rsync.js) put the actual command output, tail-truncated to 4096 chars
// — e.g. exec_list_dirs WARNs carry "max-retries exceeded" ONLY in stderr,
// and ssh's unknown-host-key prompt arrives on stdout (BUG-022). Those events
// were 'unknown' though the production table recognizes their output.
//
// The classification text is therefore WIDER than the fingerprint text, and
// the two are deliberately decoupled: error_category is not part of the
// fingerprint, so widening classification re-keys nothing.
//
// PRECEDENCE — a FALLBACK chain, not a concatenation:
//   eventText → note.stderr → note.stdout; the first text that either layer
//   recognizes wins. A concatenation would let a stderr pattern that sits
//   higher in the table override a category the eventText already earned,
//   reclassifying events that are correctly classified today. The fallback
//   is strictly additive: an event changes category only if it was 'unknown'
//   under eventText alone (unit-enforced). That is also what keeps a backfill
//   of stored rows scoped to error_category = 'unknown'.
//
// `text` may be passed pre-computed (flatten extracts it once for the
// fingerprint); it MUST equal eventText(event).
// ---------------------------------------------------------------------------
function noteField(event, key) {
  const note =
    event && typeof event === "object" && event.note && typeof event.note === "object"
      ? event.note
      : {};
  return typeof note[key] === "string" ? note[key] : "";
}

function classifyEvent(event, text = eventText(event)) {
  return toResult(match(text) || match(noteField(event, "stderr")) || match(noteField(event, "stdout")));
}

// UNKNOWN is module-private: exporting it invited circular test assertions
// (deepStrictEqual against the same object proves nothing). Tests pin the
// literal field values instead.
module.exports = { classify, classifyEvent };
