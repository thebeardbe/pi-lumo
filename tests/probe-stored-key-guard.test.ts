import assert from "node:assert/strict";
import { test } from "node:test";

import { createHarness, limitResponse } from "./helpers/extension-harness.ts";

const drainTicks = async (count = 5): Promise<void> => {
  for (let index = 0; index < count; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

const EMPTY_KEY_PHRASE = /stored \/login API key is empty/i;
const MALFORMED_PHRASE = /malformed API key/i;

for (const [name, key] of [
  ["empty", ""],
  ["spaces", "   "],
  ["tabs and newlines", "\t\n  \n"],
]) {
  test(`stored api_key with ${name} key skips explicit detect without env fallback, fetch or state`, async (t) => {
    const h = createHarness({
      auth: { lumo: { type: "api_key", key } },
      env: { LUMO_API_KEY: "env-key" },
    });
    t.after(() => h.cleanup());
    const session = h.newSession();
    h.setFetchHandler(() => limitResponse(262144));

    await session.runCommand("detect");

    assert.equal(h.fetchCalls.length, 0, "must not fetch with the env key or a blank stored key");
    assert.equal(h.stateFileExists(), false, "skipping must not persist a probe outcome");
    assert.equal(h.state()?.probeOutcome, undefined);
    const skipLogs = h.logs.filter((line) => EMPTY_KEY_PHRASE.test(line));
    assert.equal(skipLogs.length, 1, "exactly one clear skip log line");
    assert.match(skipLogs[0], /^\[pi-lumo\] probe skipped: /);
    assert.match(skipLogs[0], /\/lumo-plan/);
    assert.equal(h.logs.length, 1, "the skip explanation is not duplicated");
    assert.ok(
      session.notifications.some((entry) => entry.kind === "error" && /skipped/.test(entry.message)),
      "explicit detect tells the user it was skipped",
    );
  });

  test(`stored api_key with ${name} key skips session_start auto-probe without env fallback, fetch or state`, async (t) => {
    const h = createHarness({
      auth: { lumo: { type: "api_key", key } },
      env: { LUMO_API_KEY: "env-key" },
    });
    t.after(() => h.cleanup());
    const session = h.newSession();
    h.setFetchHandler(() => limitResponse(262144));

    await session.emit("session_start", { type: "session_start", reason: "startup" });
    await h.waitFor(() => h.logs.length > 0, "stored-key skip log");
    await drainTicks();

    assert.equal(h.fetchCalls.length, 0, "background probe must skip instead of using env fallback");
    assert.equal(h.stateFileExists(), false, "skipping must not persist a probe outcome");
    assert.equal(h.state()?.probeOutcome, undefined);
    assert.equal(session.notifications.length, 0, "background skip stays silent in the UI");
    assert.equal(h.logs.length, 1, "exactly one clear skip log line");
    assert.match(h.logs[0], /^\[pi-lumo\] probe skipped: /);
    assert.match(h.logs[0], EMPTY_KEY_PHRASE);
    assert.match(h.logs[0], /\/lumo-plan/);
    assert.equal(session.providers.length, 1, "no provider re-registration on skip");
    assert.equal(session.lumoContextWindow(), 524288);
  });
}

for (const [name, key] of [
  ["number", 12345],
  ["boolean", false],
  ["null", null],
  ["object", { nested: "value" }],
  ["missing", undefined],
] as const) {
  test(`stored api_key with a non-string ${name} key skips explicit detect without throwing, fetching or changing state`, async (t) => {
    const timestamp = "2026-12-20T00:00:00.000Z";
    const h = createHarness({
      state: { selected: 262144, selectedAt: timestamp, updatedAt: timestamp },
      auth: { lumo: { type: "api_key", key } },
      env: { LUMO_API_KEY: "env-key" },
    });
    t.after(() => h.cleanup());
    const session = h.newSession();
    h.setFetchHandler(() => limitResponse(262144));

    await session.runCommand("detect");

    assert.equal(h.fetchCalls.length, 0, "malformed stored key must not fetch or use env fallback");
    assert.equal(h.logs.filter((line) => MALFORMED_PHRASE.test(line)).length, 1, "one malformed-key warning");
    assert.match(h.logs.find((line) => MALFORMED_PHRASE.test(line))!, /cannot probe/);
    const state = h.state();
    assert.equal(state.selected, 262144);
    assert.equal(state.selectedAt, timestamp);
    assert.equal(state.updatedAt, timestamp);
    assert.equal(state.probeOutcome, undefined, "must not record a failed probe outcome");
    assert.equal(state.probedAt, undefined);
    assert.equal(state.detected, undefined);
    assert.equal(session.providers.length, 1, "no provider re-registration on skip");
    assert.ok(
      session.notifications.some((entry) => entry.kind === "error" && /skipped/.test(entry.message)),
      "explicit detect tells the user it was skipped",
    );
  });

  test(`stored api_key with a non-string ${name} key skips session_start auto-probe without throwing, fetching or writing state`, async (t) => {
    const h = createHarness({
      auth: { lumo: { type: "api_key", key } },
      env: { LUMO_API_KEY: "env-key" },
    });
    t.after(() => h.cleanup());
    const session = h.newSession();
    h.setFetchHandler(() => limitResponse(262144));

    await session.emit("session_start", { type: "session_start", reason: "startup" });
    await h.waitFor(() => h.logs.length > 0, "malformed-key warning");
    await drainTicks();

    assert.equal(h.fetchCalls.length, 0, "malformed stored key must not fetch or use env fallback");
    assert.equal(h.logs.filter((line) => MALFORMED_PHRASE.test(line)).length, 1, "one malformed-key warning");
    assert.equal(h.stateFileExists(), false, "skipping must not persist a probe outcome");
    assert.equal(h.state()?.probeOutcome, undefined);
    assert.equal(session.notifications.length, 0, "background skip stays silent in the UI");
    assert.equal(session.providers.length, 1, "no provider re-registration on skip");
    assert.equal(session.lumoContextWindow(), 524288);
  });
}
