import assert from "node:assert/strict";
import { test } from "node:test";

import { createHarness, limitResponse } from "./helpers/extension-harness.ts";

const drainTicks = async (count = 5): Promise<void> => {
  for (let index = 0; index < count; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

const oauthCredential = { type: "oauth", refresh: "r", access: "a", expires: 123 };
const skipLines = (logs: string[]): string[] => logs.filter((line) => line.includes("probe skipped:"));

test("non-api_key stored credential (oauth) explicit detect with UI surfaces credential-type skip detail and skips fetch/state", async (t) => {
  const h = createHarness({
    auth: { lumo: oauthCredential },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect", session.ctx({ hasUI: true }));

  assert.equal(h.fetchCalls.length, 0, "must not fall back to LUMO_API_KEY for a stored oauth credential");
  assert.equal(h.stateFileExists(), false, "skipping must not persist a probe outcome");
  assert.equal(h.state()?.probeOutcome, undefined);

  const skipped = session.notifications.filter((entry) => /skipped/i.test(entry.message));
  assert.equal(skipped.length, 1, "explicit detect sends one skip notification");
  assert.equal(skipped[0].kind, "error");
  assert.match(skipped[0].message, /stored \/login credential is not an API key \(type: oauth\)/);
  assert.match(skipped[0].message, /\/lumo-plan/);

  const skipLogs = skipLines(h.logs);
  assert.equal(skipLogs.length, 1, "the skip outcome is logged exactly once");
  assert.match(skipLogs[0], /^\[pi-lumo\] probe skipped: /);
  assert.match(skipLogs[0], /\(type: oauth\)/);
  assert.equal(
    h.logs.filter((line) => line.includes("Lumo context probe skipped")).length,
    0,
    "notification text is not duplicated to stderr",
  );
});

test("non-api_key stored credential (oauth) explicit detect without UI logs a single skip line with the detail", async (t) => {
  const h = createHarness({
    auth: { lumo: oauthCredential },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect", session.ctx({ hasUI: false }));

  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.stateFileExists(), false);
  assert.equal(session.notifications.length, 0, "no UI must not record notifications");

  const skipLogs = skipLines(h.logs);
  assert.equal(skipLogs.length, 1, "exactly one skip-outcome line");
  assert.match(
    skipLogs[0],
    /^\[pi-lumo\] probe skipped: the stored \/login credential is not an API key \(type: oauth\)/,
  );
  assert.match(skipLogs[0], /\/lumo-plan/);
});

test("non-api_key stored credential with an unknown type names that type in the skip detail", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "bearer", token: "opaque-token" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect", session.ctx({ hasUI: false }));

  assert.equal(h.fetchCalls.length, 0, "any non-api_key credential type must skip without env fallback");
  assert.equal(h.stateFileExists(), false);
  const skipLogs = skipLines(h.logs);
  assert.equal(skipLogs.length, 1);
  assert.match(skipLogs[0], /not an API key \(type: bearer\)/);
});

test("non-api_key stored credential background probe skips silently with no fetch or state change", async (t) => {
  const h = createHarness({
    auth: { lumo: oauthCredential },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => skipLines(h.logs).length > 0, "oauth background skip log");
  await drainTicks();

  assert.equal(h.fetchCalls.length, 0, "background probe must not use env fallback for a stored oauth credential");
  assert.equal(h.stateFileExists(), false, "skipping must not persist a probe outcome");
  assert.equal(session.notifications.length, 0, "background skip stays silent in the UI");
  const skipLogs = skipLines(h.logs);
  assert.equal(skipLogs.length, 1);
  assert.match(skipLogs[0], /\(type: oauth\)/);
  assert.equal(session.providers.length, 1, "no provider re-registration on skip");
  assert.equal(session.lumoContextWindow(), 524288);
});

test("non-api_key stored credential skip leaves pre-existing state untouched and records no failed outcome", async (t) => {
  const timestamp = "2026-12-20T00:00:00.000Z";
  const h = createHarness({
    state: { selected: 262144, selectedAt: timestamp, updatedAt: timestamp },
    auth: { lumo: oauthCredential },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(131072));

  await session.runCommand("detect");

  assert.equal(h.fetchCalls.length, 0);
  const state = h.state();
  assert.equal(state.selected, 262144);
  assert.equal(state.selectedAt, timestamp);
  assert.equal(state.updatedAt, timestamp);
  assert.equal(state.probeOutcome, undefined, "must not record a failed probe outcome");
  assert.equal(state.probedAt, undefined);
  assert.equal(state.detected, undefined);
  assert.equal(session.providers.length, 1, "no provider re-registration on skip");
});

test("malformed stored api_key with a non-string key surfaces detail and warning on explicit detect with UI", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: 12345 } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect", session.ctx({ hasUI: true }));

  assert.equal(h.fetchCalls.length, 0, "malformed stored key must not fetch or use env fallback");
  assert.equal(h.stateFileExists(), false, "skipping must not persist a probe outcome");

  const skipped = session.notifications.filter((entry) => /skipped/i.test(entry.message));
  assert.equal(skipped.length, 1, "explicit detect sends one skip notification");
  assert.equal(skipped[0].kind, "error");
  assert.match(skipped[0].message, /malformed/i);
  assert.match(skipped[0].message, /not a string/i);
  assert.match(skipped[0].message, /run \/login again/i);

  assert.equal(
    h.logs.filter((line) => /malformed API key.*cannot probe/i.test(line)).length,
    1,
    "stderr warning is emitted exactly once",
  );
  const skipLogs = skipLines(h.logs);
  assert.equal(skipLogs.length, 1, "the skip outcome is logged exactly once");
  assert.match(skipLogs[0], /^\[pi-lumo\] probe skipped: /);
  assert.match(skipLogs[0], /malformed, not a string; run \/login again/i);
});

test("malformed stored api_key with a non-string key explicit detect without UI logs one skip line with the detail", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: { nested: "value" } } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect", session.ctx({ hasUI: false }));

  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.stateFileExists(), false);
  assert.equal(session.notifications.length, 0, "no UI must not record notifications");

  assert.equal(
    h.logs.filter((line) => /malformed API key.*cannot probe/i.test(line)).length,
    1,
    "stderr warning is still present",
  );
  const skipLogs = skipLines(h.logs);
  assert.equal(skipLogs.length, 1, "exactly one skip-outcome line");
  assert.match(skipLogs[0], /^\[pi-lumo\] probe skipped: /);
  assert.match(skipLogs[0], /the stored \/login API key is malformed, not a string; run \/login again/);
  assert.equal(
    h.logs.filter((line) => line.includes("Lumo context probe skipped")).length,
    0,
    "notification text is not duplicated to stderr",
  );
});

test("malformed stored api_key with a missing key skips background probe with detail, warning and no state", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => skipLines(h.logs).length > 0, "malformed background skip log");
  await drainTicks();

  assert.equal(h.fetchCalls.length, 0, "missing stored key must not fetch or use env fallback");
  assert.equal(h.stateFileExists(), false, "skipping must not persist a probe outcome");
  assert.equal(session.notifications.length, 0, "background skip stays silent in the UI");
  assert.equal(
    h.logs.filter((line) => /malformed API key.*cannot probe/i.test(line)).length,
    1,
    "stderr warning is emitted once",
  );
  const skipLogs = skipLines(h.logs);
  assert.equal(skipLogs.length, 1);
  assert.match(skipLogs[0], /malformed, not a string; run \/login again/);
  assert.equal(session.providers.length, 1);
  assert.equal(session.lumoContextWindow(), 524288);
});

test("env fallback still works when auth.json has credentials for other providers but none for lumo", async (t) => {
  const h = createHarness({
    auth: { openai: { type: "api_key", key: "other-provider-key" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect", session.ctx({ hasUI: false }));

  assert.equal(h.fetchCalls.length, 1);
  const headers = h.fetchCalls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer env-key");
  assert.equal(h.state().detected, 262144);
  assert.equal(h.state().probeOutcome, "limit");
  assert.equal(skipLines(h.logs).length, 0);
});

test("background probe falls back to LUMO_API_KEY when no stored credential exists at all", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "env-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.state()?.probeOutcome === "limit", "background env-key probe result");
  await drainTicks();

  assert.equal(h.fetchCalls.length, 1);
  const headers = h.fetchCalls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer env-key");
  assert.equal(h.state().detected, 262144);
  assert.equal(h.state().probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(skipLines(h.logs).length, 0);
});
