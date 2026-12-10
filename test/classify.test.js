// domain/classify.js — verifies the wrapper reproduces the copied production
// table's first-match-wins semantics (docs/error-taxonomy.md), including the
// two ordering rationales documented in connection_regex.js itself.
const test = require("node:test");
const assert = require("node:assert");
const { classify } = require("../domain/classify");

// The literal unknown result — deliberately NOT imported from the module so a
// typo in the module's fallback values cannot self-verify.
const UNKNOWN_LITERAL = {
  error_category: "unknown",
  error_type: "",
  manual_intervention: false,
  successful_acquisition: false,
};
const {
  connection_regexes,
  extractConnectionError,
} = require("../utils/classify/connection_regex");

test("known signals map to their categories", () => {
  assert.strictEqual(classify("Connection timed out").error_category, "connection_timeout");
  assert.strictEqual(classify("error: max-retries exceeded").error_category, "max_retries");
  assert.strictEqual(
    classify("ssh: connect to host 10.0.0.1 port 22: No route to host").error_category,
    "host_unreachable"
  );
  assert.strictEqual(
    classify("curl: (28) Failed to connect to 10.1.2.3 port 443 after 30000 ms: Timeout was reached")
      .error_category,
    "connection_timeout"
  );
  assert.strictEqual(classify("mget: Access failed: 550 the.zip").error_category, "file_missing_partial");
  const cred = classify("Permission denied (publickey,password)");
  assert.strictEqual(cred.error_category, "credentials");
  assert.strictEqual(cred.error_type, "credentials");
  assert.strictEqual(cred.manual_intervention, true);
});

test("ordering: root-cause auth signal beats downstream rsync symptom", () => {
  // When SSH auth fails, rsync also reports "connection unexpectedly closed"
  // in the same stderr — the auth signal must win (documented in the table).
  const text =
    "Permission denied (publickey).\nrsync: connection unexpectedly closed (0 bytes received so far)";
  assert.strictEqual(classify(text).error_category, "credentials");
});

test("ordering: session_timeout still wins next to the (now retired) known-hosts warning", () => {
  const text =
    "Warning: Permanently added '10.0.0.5' (ED25519) to the list of known hosts.\n" +
    "Timeout, server 10.0.0.5 not responding";
  assert.strictEqual(classify(text).error_category, "session_timeout");
});

// Phase 7 re-sync (data_acquisition f044c75, a61f231, 65b6da7).
test("host_key_new is retired upstream (BUG-023): the known-hosts warning alone is not a category", () => {
  const res = classify("Warning: Permanently added '10.0.0.5' (ED25519) to the list of known hosts.");
  assert.strictEqual(res.error_category, "unknown");
  assert.ok(
    !connection_regexes.some((r) => r.error_category === "host_key_new"),
    "host_key_new must not come back into the mirror"
  );
});

test("host_key_unknown: strict-checking and interactive-prompt shapes are key-layer root causes", () => {
  for (const text of [
    "No ED25519 host key is known for 10.0.0.5 and you have requested strict checking.",
    "Host key verification failed.",
    "sshpass: host public key is unknown",
    "The authenticity of host '10.0.0.5 (10.0.0.5)' can't be established.",
    "Are you sure you want to continue connecting (yes/no/[fingerprint])?",
  ]) {
    const res = classify(text);
    assert.strictEqual(res.error_category, "host_key_unknown", text);
    assert.strictEqual(res.error_type, "key", text);
    assert.strictEqual(res.manual_intervention, true, text);
  }
});

test("ordering: host_key_changed beats host_key_unknown (the changed banner also ends 'verification failed')", () => {
  const text =
    "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\n" +
    "Host key for 10.0.0.5 has changed and you have requested strict checking.\n" +
    "Host key verification failed.";
  assert.strictEqual(classify(text).error_category, "host_key_changed");
});

test("credentials: the sshpass scripts' own wrong-password line (BUG-023)", () => {
  assert.strictEqual(classify("sshpass: incorrect password").error_category, "credentials");
});

test("ordering: specific partial-transfer curl-28 beats generic curl-28", () => {
  const text = "curl: (28) Operation timed out after 30000 milliseconds with 512 bytes received";
  assert.strictEqual(classify(text).error_category, "partial_transfer_timeout");
});

test("successful_acquisition flag surfaces on partial categories", () => {
  const partial = classify("rsync error: some files/attrs were not transferred (see previous errors)");
  assert.strictEqual(partial.error_category, "rsync_partial");
  assert.strictEqual(partial.successful_acquisition, true);
});

test("no match / no text → unknown (literal values pinned)", () => {
  assert.deepStrictEqual(classify("something entirely novel"), UNKNOWN_LITERAL);
  assert.deepStrictEqual(classify(""), UNKNOWN_LITERAL);
  assert.deepStrictEqual(classify(null), UNKNOWN_LITERAL);
});

// The mirror must stay BYTE-identical to data_acquisition's
// util/tools/connection_regex.js (never edited here). The container cannot see
// the data_acquisition tree, so the bytes are pinned by hash: an accidental
// local edit fails here, and a deliberate re-sync updates this pin together
// with the source commit it came from (recorded in markdown/PHASE_LOG.md).
// Source: data_acquisition DEV_docker aba17f8 (slow_pull, Phase 7 follow-up).
const MIRROR_SHA256 = "ae01d1401b0dc3d410d97a63849dc1e732d1b12b1051191173ba571d0a03ac9b";

test("mirror is byte-identical to the pinned data_acquisition source", () => {
  const crypto = require("node:crypto");
  const fs = require("node:fs");
  const path = require("node:path");
  const bytes = fs.readFileSync(path.join(__dirname, "../utils/classify/connection_regex.js"));
  assert.strictEqual(crypto.createHash("sha256").update(bytes).digest("hex"), MIRROR_SHA256);
});

test("copied table is intact: 29 ordered entries, none with /g flags", () => {
  assert.strictEqual(connection_regexes.length, 29);
  for (const entry of connection_regexes) {
    assert.strictEqual(entry.re.global, false, `${entry.error_category} must not use /g`);
    assert.ok(entry.error_category, "every entry carries an error_category");
    assert.ok(entry.error_type, "every entry carries an error_type");
  }
});

// ============================================================================
// Phase 6: the ENGINE LAYER (engine_regexes.js) — layering + no-collision +
// one classification test per family (texts are the producers' real messages).
// ============================================================================
const { engine_regexes } = require("../utils/classify/engine_regexes");

test("classify layering: production first, engine only on miss, unknown when both miss", async (t) => {
  await t.test("a production-covered text classifies EXACTLY as before the layer existed", () => {
    // The layering invariant: the engine table can extend, never reinterpret.
    const res = classify("Connection timed out");
    assert.equal(res.error_category, "connection_timeout");
    const res2 = classify("rsync error: timeout in data send/receive");
    assert.equal(res2.error_category, "rsync_io_timeout");
  });

  await t.test("NO engine pattern matches any production-covered sample text", () => {
    // The durable no-collision sweep: one real sample per production pattern.
    // If an engine regex ever matches one of these, the layer has started
    // reinterpreting production vocabulary — the exact thing it must never do.
    const productionSamples = [
      "TIMED OUT (exit 124, outer timeout 840s)",
      "Connection timed out",
      "error: max-retries exceeded",
      "Connection to 10.0.0.1 port 22 timed out",
      "Timeout, server 10.0.0.1 not responding",
      "curl: (28) Operation timed out after 5000 milliseconds with 10 out of 20 bytes received",
      "curl: (28) Operation timed out",
      "curl: (56) Recv failure: Connection reset by peer",
      "curl: (92) HTTP/2 stream 5 was not closed cleanly",
      "ssh: connect to host 10.0.0.1 port 22: No route to host",
      "rsync: connect to host 10.0.0.1 port 873: Connection refused",
      "remote host identification has changed",
      "No ED25519 host key is known for 10.0.0.1 and you have requested strict checking.",
      "Are you sure you want to continue connecting (yes/no/[fingerprint])?",
      "Unable to negotiate with 10.0.0.1 port 22: no matching key exchange method found",
      "Login failed",
      "Permission denied (publickey,password)",
      "rsync: connection unexpectedly closed (0 bytes received so far)",
      "rsync error: timeout in data send/receive (code 30)",
      "error in rsync protocol data stream (code 12)",
      "mget: Access failed: Permission denied",
      "mget: Access failed: No such file",
      "mget: Access failed: 550 The system cannot find the file specified.",
      "mget: *.zip: no files found",
      "mirror: Logging.zip: open failed",
      "rsync: [sender] link_stat \"/data/x\" failed: No such file or directory (2)",
      "rsync error: some files/attrs were not transferred (see previous errors) (code 23)",
      "scp: No match",
    ];
    for (const text of productionSamples) {
      const prod = extractConnectionError(text, connection_regexes);
      assert.ok(prod, `sample no longer matches production (fixture rot): ${text}`);
      const eng = extractConnectionError(text, engine_regexes);
      assert.equal(eng, null, `engine pattern also matches production text: "${text}" → ${eng?.error_category}`);
    }
  });

  await t.test("a text neither table knows stays unknown", () => {
    const res = classify("Error: Command failed: ./jobs/mmb/read/sh/rsync_mmb.sh SME1 args");
    assert.equal(res.error_category, "unknown");
  });

  await t.test("engine entries obey the production table's hygiene rules", () => {
    for (const entry of engine_regexes) {
      assert.ok(!entry.re.flags.includes("g"), `${entry.error_category}: /g flag is stateful .test() poison`);
      assert.equal(typeof entry.error_type, "string");
      assert.equal(typeof entry.manual_intervention, "boolean");
      assert.equal(typeof entry.successful_acquisition, "boolean");
    }
  });
});

test("classify: each engine family's real producer text lands on its category", async (t) => {
  const cases = [
    ["NO TUNNEL FOUND", "tunnel_not_found"],
    ["missing host_ip", "config_missing"],
    ["missing credentials_group", "config_missing"],
    ["missing acquisition_script", "config_missing"],
    ["TypeError: Invalid authentication tag length", "credential_decrypt_error"],
    ["JOB HALTED", "job_halted"],
    // round-1 review (medium): the NON-CONFORMANT variant is a pre-acquisition
    // config gate (mmb/index.js:37-45), NOT a mid-run halt — and its entry must
    // stay ordered above ^JOB HALTED for this case to pass (first match wins).
    ["JOB HALTED -> NON-CONFORMANT config", "config_missing"],
    ["File not present", "input_file_missing"],
    ["File Not Present", "input_file_missing"],
    // round-1 review (medium): GE's explicit thrown message (GE_CT_CV_MRI.js:139-144)
    ["File not found in directory: /opt/resources/acqu_files/SME1/x.log", "input_file_missing"],
    ["no such file or directory", "input_file_missing"],
    ["Error: ENOENT: no such file or directory, stat '/opt/resources/acqu_files/SME1/x.log'", "input_file_missing"],
    ["Error: ENOENT: no such file or directory, scan '/opt/resources/x'", "input_file_missing"],
    ["TypeError: Cannot read properties of null (reading 'toString')", "unhandled_type_error"],
    ["TypeError: Cannot read properties of undefined (reading 'groups')", "unhandled_type_error"],
    ["datetime object null", "datetime_parse_null"],
    ["No new file data. Delta: 0", "no_new_data"],
    ["No new files detected", "no_new_data"],
    ["Delta is negative value: -5043494. Reading entire file.", "counter_reset_reread"],
  ];
  for (const [text, category] of cases) {
    await t.test(`"${text.slice(0, 44)}" → ${category}`, () => {
      const res = classify(text);
      assert.equal(res.error_category, category);
    });
  }

  await t.test("the inconclusive family deliberately stays unknown", () => {
    // Generic execFile wrapper text — root cause unreadable from the message;
    // the prompt's rule: inconclusive families are NOT guessed.
    assert.equal(classify("Error: Command failed: ./jobs/mmb/read/sh/rsync_mmb.sh SME00123").error_category, "unknown");
  });

  await t.test("round-1 review: ambiguous producer texts deliberately stay unknown", () => {
    // "No new monitoring data found." (insert_jsonb_data.js:134-141, HIGH):
    // fires whenever jsonData stayed empty — including after absent files and
    // catch-all read errors — so it is not proof of normal inactivity.
    assert.equal(classify("No new monitoring data found.").error_category, "unknown");
    // Bare "File not found" (medium): lod_eventlog.js emits it on a genuine
    // existsSync miss, but insert_jsonb_data.js:91-102 relabels ANY caught
    // read/exec error the same way (no error.code check). Same text, two truth
    // values → a text-only classifier must not guess.
    assert.equal(classify("File not found").error_category, "unknown");
  });
});

// ============================================================================
// Phase 7: classifyEvent — classification reads eventText → note.stderr →
// note.stdout (fallback, first recognized wins); the fingerprint is untouched.
// Fixtures are the live shapes (incidents.error_events, 2026-12-09).
// ============================================================================
const { classifyEvent } = require("../domain/classify");
const { eventText, fingerprint, FP_VERSION } = require("../domain/fingerprint");

test("classifyEvent: reads note.stderr / note.stdout when eventText is silent or unrecognized", async (t) => {
  await t.test("exec_list_dirs WARN: the cause is only in stderr (7k events/week were 'unknown')", () => {
    const ev = {
      type: "WARN",
      func: "exec_list_dirs",
      note: {
        system_id: "SME01234",
        stderr: "cd: Fatal error: max-retries exceeded\nls: Fatal error: max-retries exceeded\n",
        stdout: "\n",
      },
    };
    assert.strictEqual(eventText(ev), "");
    assert.strictEqual(classifyEvent(ev).error_category, "max_retries");
  });

  await t.test("exec_hhm_data_grab WARN: partial pull in stderr", () => {
    const ev = {
      type: "WARN",
      func: "exec_hhm_data_grab",
      note: { stderr: "_align.hist)\nmget: Access failed: No such file (TubeSpits.csv)\n", stdout: "" },
    };
    const res = classifyEvent(ev);
    assert.strictEqual(res.error_category, "file_missing_partial");
    assert.strictEqual(res.successful_acquisition, true);
  });

  await t.test("the new producer shape: note.message is the bare regex message, stderr carries the signal", () => {
    // data_acquisition now writes note.message = "max-retries exceeded" (the
    // matched entry's .message). That text alone matches nothing — the fallback
    // to stderr is what classifies it.
    const ev = {
      note: { message: "max-retries exceeded", stderr: "ls: Fatal error: max-retries exceeded\n" },
    };
    assert.strictEqual(classifyEvent(ev).error_category, "max_retries");
  });

  await t.test("stdout is consulted after stderr (ssh's unknown-host-key prompt arrives on stdout)", () => {
    const ev = {
      note: {
        stderr: "something unrecognized",
        stdout: "The authenticity of host '10.0.0.5 (10.0.0.5)' can't be established.",
      },
    };
    assert.strictEqual(classifyEvent(ev).error_category, "host_key_unknown");
    const both = { note: { stderr: "Connection timed out", stdout: "Are you sure you want to continue connecting" } };
    assert.strictEqual(classifyEvent(both).error_category, "connection_timeout", "stderr precedes stdout");
  });

  await t.test("STRICTLY ADDITIVE: a recognized eventText is never overridden by stderr", () => {
    // credentials sits BELOW connection_timeout in the table, so a concatenation
    // would flip this event to connection_timeout. The fallback must not.
    const ev = { err_msg: "Permission denied (publickey).", note: { stderr: "Connection timed out" } };
    assert.strictEqual(classifyEvent(ev).error_category, "credentials");
    assert.deepStrictEqual(classifyEvent(ev), classify(eventText(ev)));
  });

  await t.test("no text anywhere / non-string fields → unknown (literal values pinned)", () => {
    assert.deepStrictEqual(classifyEvent({}), UNKNOWN_LITERAL);
    assert.deepStrictEqual(classifyEvent(null), UNKNOWN_LITERAL);
    assert.deepStrictEqual(classifyEvent({ note: { stderr: 42, stdout: ["x"] } }), UNKNOWN_LITERAL);
    assert.deepStrictEqual(classifyEvent({ note: "not an object" }), UNKNOWN_LITERAL);
  });

  await t.test("for every event classify(eventText) recognizes, classifyEvent agrees exactly", () => {
    const samples = [
      { err_msg: "rsync error: timeout in data send/receive (code 30)", note: { stderr: "Host key verification failed." } },
      { note: { message: "JOB HALTED", stderr: "Connection timed out" } },
      { note: { txt: "NO TUNNEL FOUND", stdout: "Login failed" } },
    ];
    for (const ev of samples) {
      const narrow = classify(eventText(ev));
      if (narrow.error_category !== "unknown") assert.deepStrictEqual(classifyEvent(ev), narrow);
    }
  });
});

test("fingerprint is unchanged by the wider classification text (FP_VERSION stays 1)", () => {
  assert.strictEqual(FP_VERSION, 1);
  const base = { type: "WARN", func: "exec_list_dirs", tag: "", note: { system_id: "SME01234" } };
  const withOutput = { ...base, note: { ...base.note, stderr: "ls: Fatal error: max-retries exceeded\n", stdout: "x" } };
  assert.strictEqual(fingerprint("data_acquisition", withOutput), fingerprint("data_acquisition", base));
});
