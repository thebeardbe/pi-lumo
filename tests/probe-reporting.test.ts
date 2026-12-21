import assert from "node:assert/strict";
import { test } from "node:test";

import {
  acceptedResponse,
  createHarness,
  deferred,
  errorResponse,
  limitResponse,
} from "./helpers/extension-harness.ts";

const APPLY_PREFIX = "context window for lumo-lite and lumo-max: ";

test("no-UI kept-selection probe reports exactly one stderr line", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const detectPromise = session.runCommand("detect", session.ctx({ hasUI: false }));
  await h.waitFor(() => h.fetchCalls.length === 1, "explicit probe started");
  await session.runCommand("512k", session.ctx({ hasUI: false }));
  pending.resolve(limitResponse(262144));
  await detectPromise;

  const state = h.state();
  assert.equal(state.selected, 524288);
  assert.equal(state.detected, 262144);
  assert.equal(session.lumoContextWindow(), 524288);
  assert.equal(session.notifications.length, 0, "no UI must not record notifications");

  const resultLines = h.logs.filter((line) =>
    line.includes("keeping your explicit /lumo-plan choice"),
  );
  assert.equal(resultLines.length, 1, "exactly one result line");
  assert.match(
    resultLines[0],
    /262144 tokens; keeping your explicit \/lumo-plan choice of 524288 tokens$/,
  );
  assert.equal(
    h.logs.filter((line) => line.includes(`${APPLY_PREFIX}262144 (detected)`)).length,
    0,
    "no second state-change line for the same probe outcome",
  );
});

test("no-UI accepted probe reports exactly one stderr line", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => acceptedResponse());

  await session.runCommand("detect", session.ctx({ hasUI: false }));

  assert.equal(h.state().probeOutcome, "accepted");
  assert.equal(session.notifications.length, 0);
  assert.equal(session.lumoContextWindow(), 524288);

  const resultLines = h.logs.filter((line) => line.includes("prompt was accepted"));
  assert.equal(resultLines.length, 1, "exactly one result line");
  assert.match(resultLines[0], /^\[pi-lumo\] probe: /);
  assert.equal(
    h.logs.filter((line) => line.includes("Lumo probe:")).length,
    0,
    "no second near-identical notification line",
  );
  assert.equal(
    h.logs.filter((line) => line.includes(APPLY_PREFIX)).length,
    0,
    "no extra state-change line for the accepted outcome",
  );
});

test("no-UI failed probe reports exactly one stderr line", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => errorResponse(500, "boom"));

  await session.runCommand("detect", session.ctx({ hasUI: false }));

  assert.equal(h.state().probeOutcome, "failed");
  assert.equal(session.notifications.length, 0);
  assert.equal(session.lumoContextWindow(), 524288);

  const failureLines = h.logs.filter((line) => line.includes("HTTP 500: boom"));
  assert.equal(failureLines.length, 1, "failure is logged exactly once");
  assert.match(failureLines[0], /^\[pi-lumo\] probe failed: /);
  assert.equal(
    h.logs.filter((line) => line.includes("Lumo context probe failed")).length,
    0,
    "no second near-identical failure line",
  );
  assert.equal(
    h.logs.filter((line) => line.includes(APPLY_PREFIX)).length,
    0,
    "no extra state-change line for the failed outcome",
  );
});

test("no-UI detected probe reports exactly one stderr line", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect", session.ctx({ hasUI: false }));

  const state = h.state();
  assert.equal(state.detected, 262144);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(session.notifications.length, 0);

  const detectedLines = h.logs.filter((line) => line.includes("262144"));
  assert.equal(detectedLines.length, 1, "exactly one line mentions the detected limit");
  assert.match(detectedLines[0], /^\[pi-lumo\] Lumo context window detected: 262144 tokens$/);
  assert.equal(
    h.logs.filter((line) => line.includes(APPLY_PREFIX)).length,
    0,
    "no second state-change line for the same probe outcome",
  );
});

test("UI kept-selection probe sends exactly one notification", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const detectPromise = session.runCommand("detect", session.ctx({ hasUI: true }));
  await h.waitFor(() => h.fetchCalls.length === 1, "explicit probe started");
  await session.runCommand("512k", session.ctx({ hasUI: true }));
  pending.resolve(limitResponse(262144));
  await detectPromise;

  const state = h.state();
  assert.equal(state.selected, 524288);
  assert.equal(state.detected, 262144);
  assert.equal(session.lumoContextWindow(), 524288);

  const resultNotifications = session.notifications.filter((entry) =>
    entry.message.includes("keeping your explicit /lumo-plan choice"),
  );
  assert.equal(resultNotifications.length, 1, "one notification for the outcome");
  assert.equal(resultNotifications[0].kind, "info");
  assert.match(
    resultNotifications[0].message,
    /262144 tokens; keeping your explicit \/lumo-plan choice of 524288 tokens/,
  );
  assert.equal(
    session.notifications.filter((entry) => entry.message.includes("Lumo probe reported")).length,
    1,
  );
  assert.equal(
    h.logs.filter((line) => line.includes("keeping your explicit /lumo-plan choice")).length,
    1,
    "the outcome is logged once, not duplicated",
  );
});

test("UI accepted probe sends exactly one notification", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => acceptedResponse());

  await session.runCommand("detect", session.ctx({ hasUI: true }));

  const resultNotifications = session.notifications.filter((entry) =>
    entry.message.includes("prompt was accepted"),
  );
  assert.equal(resultNotifications.length, 1, "one notification for the outcome");
  assert.equal(resultNotifications[0].kind, "info");
  assert.match(resultNotifications[0].message, /^Lumo probe: /);
  assert.equal(
    h.logs.filter((line) => line.includes("prompt was accepted")).length,
    1,
    "accepted probe is still logged once",
  );
  assert.equal(
    h.logs.filter((line) => line.includes("Lumo probe:")).length,
    0,
    "notification text is not duplicated to stderr",
  );
});

test("UI failed probe logs once and sends exactly one notification", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => errorResponse(500, "boom"));

  await session.runCommand("detect", session.ctx({ hasUI: true }));

  const errors = session.notifications.filter(
    (entry) => entry.kind === "error" && entry.message.includes("context probe failed"),
  );
  assert.equal(errors.length, 1, "one error notification for the failed probe");
  assert.match(errors[0].message, /HTTP 500: boom/);
  assert.equal(
    h.logs.filter((line) => line.includes("probe failed: HTTP 500: boom")).length,
    1,
    "failure is logged exactly once",
  );
  assert.equal(
    h.logs.filter((line) => line.includes("Lumo context probe failed")).length,
    0,
    "notification text is not duplicated to stderr",
  );
});

test("UI detected probe sends exactly one notification", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect", session.ctx({ hasUI: true }));

  const detectedNotifications = session.notifications.filter((entry) =>
    entry.message.includes("detected: 262144 tokens"),
  );
  assert.equal(detectedNotifications.length, 1, "one notification for the outcome");
  assert.equal(detectedNotifications[0].kind, "info");
  assert.equal(
    h.logs.filter((line) => line.includes("Lumo context window detected")).length,
    0,
    "the outcome notification is not duplicated to stderr",
  );
  assert.equal(
    h.logs.filter((line) => line.includes(`${APPLY_PREFIX}262144 (detected)`)).length,
    1,
    "the applied window is logged exactly once",
  );
});
