import assert from "node:assert/strict";
import { test } from "node:test";

import { createHarness, limitResponse } from "./helpers/extension-harness.ts";

const TEMPLATE_PHRASE = /pi resolves .*for requests but the probe cannot resolve/i;

const drainTicks = async (count = 5): Promise<void> => {
  for (let index = 0; index < count; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

function probeTemplateLogs(logs: string[]): string[] {
  return logs.filter((line) => TEMPLATE_PHRASE.test(line));
}

const templateKeys = [
  { name: "!command", key: "!security find-generic-password -w" },
  { name: "$VAR", key: "$LUMO_STORED_KEY" },
  { name: "${VAR}", key: "${LUMO_STORED_KEY}" },
  { name: "embedded $", key: "prefix-$SUFFIX-suffix" },
  { name: "leading whitespace before !", key: "   !echo stored-key" },
];

for (const { name, key } of templateKeys) {
  test(`stored template credential (${name}) skips explicit detect with no fetch or state`, async (t) => {
    const h = createHarness({
      auth: { lumo: { type: "api_key", key } },
      env: { LUMO_API_KEY: "env-key" },
    });
    t.after(() => h.cleanup());
    const session = h.newSession();
    h.setFetchHandler(() => limitResponse(262144));

    await session.runCommand("detect");

    assert.equal(h.fetchCalls.length, 0, "a template-looking stored key must not trigger a fetch");
    assert.equal(h.stateFileExists(), false, "skipping must not persist a probe outcome");
    assert.equal(h.state()?.probeOutcome, undefined);
    assert.equal(h.logs.length, 1, "exactly one clear log line");
    assert.match(h.logs[0], TEMPLATE_PHRASE);
    assert.match(h.logs[0], /\/lumo-plan/);
    assert.equal(probeTemplateLogs(h.logs).length, 1);
    assert.ok(
      session.notifications.some((entry) => entry.kind === "error" && /skipped/.test(entry.message)),
      "explicit detect still tells the user it was skipped",
    );
  });
}

test("stored template credential skips explicit detect without UI with exactly one stderr line", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: "$LUMO_STORED_KEY" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect", session.ctx({ hasUI: false }));

  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.stateFileExists(), false);
  assert.equal(session.notifications.length, 0, "no UI must not record notifications");
  const templateLogs = probeTemplateLogs(h.logs);
  assert.equal(templateLogs.length, 1, "exactly one clear template-skip log line");
  assert.match(templateLogs[0], /^\[pi-lumo\] probe skipped: /);
  assert.match(templateLogs[0], /\/lumo-plan/);
  assert.equal(
    h.logs.filter((line) => line.includes("probe skipped:")).length,
    1,
    "the skip explanation is not duplicated",
  );
});

test("session_start auto probe with a stored template credential skips with zero fetches and no state", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: "${LUMO_STORED_KEY}" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.logs.length > 0, "template skip log");
  await drainTicks();

  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.stateFileExists(), false);
  assert.equal(h.state()?.probeOutcome, undefined);
  assert.equal(session.notifications.length, 0, "background skip stays silent in the UI");
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], TEMPLATE_PHRASE);
  assert.match(h.logs[0], /\/lumo-plan/);
  assert.equal(session.providers.length, 1);
  assert.equal(session.lumoContextWindow(), 524288);
});

test("template skip does not record probeOutcome or alter pre-existing state", async (t) => {
  const timestamp = "2026-12-20T00:00:00.000Z";
  const h = createHarness({
    state: { selected: 262144, selectedAt: timestamp, updatedAt: timestamp },
    auth: { lumo: { type: "api_key", key: "!command" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(131072));

  await session.runCommand("detect");

  const state = h.state();
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(state.selected, 262144);
  assert.equal(state.selectedAt, timestamp);
  assert.equal(state.updatedAt, timestamp);
  assert.equal(state.probeOutcome, undefined);
  assert.equal(state.probedAt, undefined);
  assert.equal(state.detected, undefined);
  assert.equal(session.providers.length, 1, "no provider re-registration on skip");
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], TEMPLATE_PHRASE);
});

test("stored template credential does not fall back to LUMO_API_KEY", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: "$LUMO_STORED_KEY" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");

  assert.equal(h.fetchCalls.length, 0, "the env fallback must not be used for a stored template");
  assert.equal(h.stateFileExists(), false);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], TEMPLATE_PHRASE);
});

test("stored literal API key is used as before and preferred over the environment", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: "literal-key-123" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");

  assert.equal(h.fetchCalls.length, 1);
  const headers = h.fetchCalls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer literal-key-123");
  assert.equal(h.state().probeOutcome, "limit");
  assert.equal(h.state().detected, 262144);
  assert.equal(probeTemplateLogs(h.logs).length, 0);
});

test("stored literal key with a non-leading ! is not treated as a template", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: "sk-!literal-key" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");

  assert.equal(h.fetchCalls.length, 1);
  const headers = h.fetchCalls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer sk-!literal-key");
  assert.equal(h.state().probeOutcome, "limit");
  assert.equal(probeTemplateLogs(h.logs).length, 0);
});

test("whitespace-only stored key skips probing and does not fall back to the environment", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: "   " } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");

  assert.equal(h.fetchCalls.length, 0, "a whitespace-only stored key must skip without trying env fallback");
  assert.equal(h.stateFileExists(), false, "skipping must not persist a probe outcome");
  assert.equal(h.state()?.probeOutcome, undefined);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /stored \/login API key is empty/);
  assert.match(h.logs[0], /\/lumo-plan/);
  assert.equal(probeTemplateLogs(h.logs).length, 0);
  assert.ok(
    session.notifications.some((entry) => entry.kind === "error" && /skipped/.test(entry.message)),
    "explicit detect tells the user it was skipped",
  );
});

test("env fallback with no stored credential is unchanged", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "env-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");

  assert.equal(h.fetchCalls.length, 1);
  const headers = h.fetchCalls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer env-key");
  assert.equal(h.state().probeOutcome, "limit");
  assert.equal(h.state().detected, 262144);
});

test("empty stored key skips without env fallback and leaves existing state untouched", async (t) => {
  const timestamp = "2026-12-20T00:00:00.000Z";
  const h = createHarness({
    state: { selected: 262144, selectedAt: timestamp, updatedAt: timestamp },
    auth: { lumo: { type: "api_key", key: "" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");

  assert.equal(h.fetchCalls.length, 0, "an empty stored key must not use env fallback");
  const state = h.state();
  assert.equal(state.selected, 262144);
  assert.equal(state.selectedAt, timestamp);
  assert.equal(state.updatedAt, timestamp);
  assert.equal(state.probeOutcome, undefined);
  assert.equal(state.probedAt, undefined);
  assert.equal(state.detected, undefined);
  assert.equal(probeTemplateLogs(h.logs).length, 0);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /stored \/login API key is empty/);
});

test("template detection applies only to the stored credential: $ and ! env values are used literally", async (t) => {
  const envKeys = ["$ENV_TEMPLATE", "${ENV_TEMPLATE}", "!echo env-key", "prefix-$suffix"];
  for (const key of envKeys) {
    const h = createHarness({ env: { LUMO_API_KEY: key } });
    t.after(() => h.cleanup());
    const session = h.newSession();
    h.setFetchHandler(() => limitResponse(262144));

    await session.runCommand("detect");

    assert.equal(h.fetchCalls.length, 1, `env key ${JSON.stringify(key)} must be sent as given`);
    const headers = h.fetchCalls[0].init.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Bearer ${key}`);
    assert.equal(h.state().probeOutcome, "limit");
    assert.equal(probeTemplateLogs(h.logs).length, 0);
  }
});

test("/lumo-plan status still reports the same status with a stored template credential", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: "$LUMO_STORED_KEY" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.runCommand("status");

  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.stateFileExists(), false);
  assert.equal(h.logs.length, 0, "status does not emit the skip log");
  assert.equal(session.notifications.length, 1);
  assert.equal(session.notifications[0].kind, "info");
  assert.match(
    session.notifications[0].message,
    /^Lumo context window: 524288 tokens \(default\); apertus-15: 131072 tokens \(enforced\); state: /,
  );
  assert.ok(session.notifications[0].message.endsWith(h.statePath));
});

test("/lumo-plan manual setting still works with a stored template credential", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: "!command" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.runCommand("256k");

  assert.equal(h.fetchCalls.length, 0);
  const state = h.state();
  assert.equal(state.selected, 262144);
  assert.ok(Number.isFinite(Date.parse(state.selectedAt)));
  assert.equal(state.probeOutcome, undefined);
  assert.equal(session.providers.length, 2);
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /context window for lumo-lite and lumo-max: 262144 \(selected\)$/);
  assert.equal(probeTemplateLogs(h.logs).length, 0);
});
