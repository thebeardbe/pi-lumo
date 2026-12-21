import assert from "node:assert/strict";
import { test } from "node:test";

import {
  acceptedResponse,
  createHarness,
  deferred,
  errorResponse,
  limitBody,
  limitResponse,
} from "./helpers/extension-harness.ts";

const drainTicks = async (count = 5): Promise<void> => {
  for (let index = 0; index < count; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

function messageEnd(overrides: Record<string, unknown> = {}): any {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      provider: "lumo",
      model: "lumo-lite",
      stopReason: "error",
      errorMessage: limitBody(262144),
      ...overrides,
    },
  };
}

test("message_end learns the window from a lumo-lite context error and re-registers", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.lumoContextWindow(), 524288);

  await session.emit("message_end", messageEnd());
  assert.equal(session.providers.length, 2);
  assert.equal(session.lumoContextWindow(), 262144);
  const state = h.state();
  assert.equal(state.detected, 262144);
  assert.equal(state.selected, undefined);
  assert.ok(session.notifications.some((entry) => entry.message.includes("learned from the API error")));
  assert.equal(h.fetchCalls.length, 0);
});

test("message_end learns from a lumo-max context error and drops a contradicting selection", async (t) => {
  const h = createHarness({ state: { selected: 524288 } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.lumoContextWindow(), 524288);

  await session.emit("message_end", messageEnd({ model: "lumo-max" }));
  const state = h.state();
  assert.equal(state.selected, undefined);
  assert.equal(state.detected, 262144);
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(session.providers.length, 2);
});

test("message_end ignores errors from non-lumo providers", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.emit("message_end", messageEnd({ provider: "openai", model: "gpt-4o" }));
  assert.equal(session.providers.length, 1);
  assert.equal(session.lumoContextWindow(), 524288);
  assert.equal(h.stateFileExists(), false);
  assert.equal(session.notifications.length, 0);
});

test("message_end ignores non-assistant messages and non-error stop reasons", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.emit("message_end", messageEnd({ role: "user" }));
  await session.emit("message_end", messageEnd({ role: "tool" }));
  await session.emit("message_end", messageEnd({ stopReason: "stop" }));
  await session.emit("message_end", messageEnd({ stopReason: "length", errorMessage: undefined }));
  await session.emit("message_end", messageEnd({ stopReason: "toolUse" }));

  assert.equal(session.providers.length, 1);
  assert.equal(session.lumoContextWindow(), 524288);
  assert.equal(h.stateFileExists(), false);
  assert.equal(session.notifications.length, 0);
});

test("message_end ignores error messages without a valid context limit", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.emit("message_end", messageEnd({ errorMessage: undefined }));
  await session.emit("message_end", messageEnd({ errorMessage: "" }));
  await session.emit("message_end", messageEnd({ errorMessage: "429 rate limited" }));
  await session.emit("message_end", messageEnd({ errorMessage: "maximum context length is 12 tokens" }));

  assert.equal(session.providers.length, 1);
  assert.equal(session.lumoContextWindow(), 524288);
  assert.equal(h.stateFileExists(), false);
  assert.equal(session.notifications.length, 0);
});

test("message_end ignores apertus-15 overflow errors (default window regression)", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.lumoContextWindow(), 524288);

  await session.emit(
    "message_end",
    messageEnd({ model: "apertus-15", errorMessage: limitBody(131072) }),
  );
  await session.emit(
    "message_end",
    messageEnd({ model: "apertus-15", errorMessage: limitBody(262144) }),
  );

  assert.equal(session.providers.length, 1, "provider must not be re-registered");
  assert.equal(session.lumoContextWindow(), 524288);
  assert.equal(h.stateFileExists(), false, "state must not be written");
  assert.equal(session.notifications.length, 0);
});

test("message_end ignores apertus-15 overflow errors (explicit selection regression)", async (t) => {
  const h = createHarness({ state: { selected: 262144 } });
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.emit(
    "message_end",
    messageEnd({ model: "apertus-15", errorMessage: limitBody(131072) }),
  );
  assert.equal(session.providers.length, 1);
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(h.state().selected, 262144);
  assert.equal(h.state().detected, undefined);
  assert.equal(session.notifications.length, 0);
});

test("message_end ignores unknown models under the lumo provider", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.emit("message_end", messageEnd({ model: "lumo-unknown" }));
  assert.equal(session.providers.length, 1);
  assert.equal(session.lumoContextWindow(), 524288);
  assert.equal(h.stateFileExists(), false);
});

test("message_end re-learning the same value is a no-op", async (t) => {
  const h = createHarness({ state: { detected: 262144 } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.providers.length, 1);

  await session.emit("message_end", messageEnd());
  assert.equal(session.providers.length, 1, "no re-registration for an unchanged value");
  assert.equal(session.notifications.length, 0);
  assert.equal(h.state().detected, 262144);
});

test("session_start starts a background probe and applies the detected limit", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(
    () => h.state()?.probeOutcome === "limit" && session.lumoContextWindow() === 262144,
    "background probe result",
  );
  await h.waitFor(() => session.notifications.length > 0, "detection notification");

  const state = h.state();
  assert.equal(state.detected, 262144);
  assert.equal(state.probeOutcome, "limit");
  assert.ok(Number.isFinite(Date.parse(state.probedAt)));
  assert.equal(session.providers.length, 2);
  assert.ok(session.notifications.some((entry) => entry.message.includes("detected: 262144 tokens")));
});

test("session_start probe request targets lumo-lite with the API key", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "probe-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.fetchCalls.length === 1, "probe request");
  await h.waitFor(() => h.state()?.probeOutcome === "limit", "probe state");

  const [call] = h.fetchCalls;
  assert.equal(call.url, "https://lumo-api.proton.me/v1/chat/completions");
  assert.equal(call.init.method, "POST");
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer probe-key");
  const body = String(call.init.body);
  assert.match(body, /"model":"lumo-lite"/);
  assert.match(body, /"max_tokens":4/);
  assert.match(body, /"reasoning_effort":"none"/);
  assert.ok(body.length > 10_000_000, "probe must be oversized");
});

test("session_start does not probe when a value is selected", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" }, state: { selected: 262144 } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(131072));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await drainTicks();
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(session.providers.length, 1);
  assert.equal(session.lumoContextWindow(), 262144);
});

test("session_start does not probe when a value is already detected", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" }, state: { detected: 131072 } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await drainTicks();
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(session.providers.length, 1);
  assert.equal(session.lumoContextWindow(), 131072);
});

test("session_start does not probe when LUMO_CONTEXT_WINDOW is set", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key", LUMO_CONTEXT_WINDOW: "262144" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(131072));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await drainTicks();
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(session.providers.length, 1);
  assert.equal(session.lumoContextWindow(), 262144);
});

test("session_start probes when LUMO_CONTEXT_WINDOW is invalid", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key", LUMO_CONTEXT_WINDOW: "bogus" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.state()?.probeOutcome === "limit", "probe after invalid env");
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(session.lumoContextWindow(), 262144);
  assert.ok(h.logs.some((line) => line.includes("ignoring LUMO_CONTEXT_WINDOW=\"bogus\"")));
});

test("session_start does not re-probe after an accepted probe", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key" },
    state: { probeOutcome: "accepted", probedAt: new Date().toISOString() },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(131072));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await drainTicks();
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(session.providers.length, 1);
  assert.equal(session.lumoContextWindow(), 524288);
});

test("session_start does not retry a failed probe within 24 hours", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key" },
    state: { probeOutcome: "failed", probedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(131072));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await drainTicks();
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(session.providers.length, 1);
});

test("session_start retries a failed probe older than 24 hours", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key" },
    state: {
      probeOutcome: "failed",
      probedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.state()?.probeOutcome === "limit", "retry after 24h");
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.state().detected, 262144);
  assert.equal(session.lumoContextWindow(), 262144);
});

test("a failed probe is persisted and suppresses another automatic probe for 24 hours", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  h.setFetchHandler(() => errorResponse(500, "boom"));

  const first = h.newSession();
  await first.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.state()?.probeOutcome === "failed", "failed marker");
  await h.waitFor(() => first.notifications.length > 0, "failure notification");
  assert.ok(Number.isFinite(Date.parse(h.state().probedAt)));
  assert.equal(h.fetchCalls.length, 1);
  assert.ok(first.notifications.some((entry) => entry.kind === "error" && entry.message.includes("context probe failed")));

  const second = h.newSession();
  await second.emit("session_start", { type: "session_start", reason: "startup" });
  await drainTicks();
  assert.equal(h.fetchCalls.length, 1, "no retry within 24h");
  assert.equal(second.providers.length, 1);

  h.writeState({ ...h.state(), probedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
  h.setFetchHandler(() => limitResponse(262144));
  const third = h.newSession();
  await third.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(
    () => h.fetchCalls.length === 2 && h.state()?.probeOutcome === "limit",
    "retry after failure window",
  );
  assert.equal(h.state().detected, 262144);
});

test("an accepted probe persists and blocks automatic re-probing until /lumo-plan auto", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  h.setFetchHandler(() => acceptedResponse());

  const first = h.newSession();
  await first.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.state()?.probeOutcome === "accepted", "accepted marker");
  await h.waitFor(() => first.notifications.length > 0, "accepted notification");
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.state().detected, undefined);
  assert.equal(first.lumoContextWindow(), 524288);

  const second = h.newSession();
  await second.emit("session_start", { type: "session_start", reason: "startup" });
  await drainTicks();
  assert.equal(h.fetchCalls.length, 1, "accepted probe must not be retried automatically");
  assert.equal(second.providers.length, 1);

  h.setFetchHandler(() => limitResponse(262144));
  await second.runCommand("auto");
  assert.equal(h.fetchCalls.length, 2, "/lumo-plan auto probes again");
  assert.equal(h.state().probeOutcome, "limit");
  assert.equal(h.state().detected, 262144);
  assert.equal(h.state().selected, undefined);
  assert.equal(second.lumoContextWindow(), 262144);
});

test("background probe vs /lumo-plan selection race keeps the explicit selection", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe started");

  await session.runCommand("512k");
  assert.equal(h.state().selected, 524288);
  assert.equal(session.lumoContextWindow(), 524288);

  pending.resolve(limitResponse(262144));
  await h.waitFor(
    () => h.state()?.probeOutcome === "limit" && session.notifications.some((entry) => entry.message.includes("keeping your explicit")),
    "background probe completion",
  );

  const state = h.state();
  assert.equal(state.selected, 524288, "explicit selection must survive the background probe");
  assert.equal(typeof state.selectedAt, "string", "selection timestamp is persisted");
  assert.equal(state.detected, 262144, "probe result is still recorded as detected");
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 524288);
  assert.ok(session.notifications.some((entry) => entry.message.includes("262144 tokens; keeping your explicit /lumo-plan choice of 524288 tokens")));
});

test("background failed probe also preserves an explicit selection", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe started");
  await session.runCommand("512k");
  assert.equal(h.state().selected, 524288);

  pending.resolve(errorResponse(500, "boom"));
  await h.waitFor(() => h.state()?.probeOutcome === "failed", "failed probe persisted");
  const state = h.state();
  assert.equal(state.selected, 524288);
  assert.equal(state.detected, undefined);
  assert.equal(session.lumoContextWindow(), 524288);
  assert.ok(session.notifications.some((entry) => entry.kind === "error" && entry.message.includes("context probe failed")));
});

test("background accepted probe also preserves an explicit selection", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe started");
  await session.runCommand("512k");
  assert.equal(h.state().selected, 524288);

  pending.resolve(acceptedResponse());
  await h.waitFor(() => h.state()?.probeOutcome === "accepted", "accepted probe persisted");
  const state = h.state();
  assert.equal(state.selected, 524288);
  assert.equal(state.detected, undefined);
  assert.equal(session.lumoContextWindow(), 524288);
});

test("an explicit /lumo-plan detect keeps a selection made while the probe was in flight", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe started");
  await session.runCommand("512k");
  assert.equal(h.state().selected, 524288);

  const detectPromise = session.runCommand("detect");
  pending.resolve(limitResponse(262144));
  await detectPromise;

  const state = h.state();
  assert.equal(state.selected, 524288, "a selection made during the probe must survive an explicit detect");
  assert.equal(typeof state.selectedAt, "string");
  assert.equal(state.detected, 262144, "the probe result is still recorded as detected");
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 524288);
  assert.ok(
    session.notifications.some((entry) =>
      entry.message.includes("keeping your explicit /lumo-plan choice of 524288 tokens"),
    ),
  );
  assert.equal(
    session.notifications.some((entry) => entry.message.includes("detected: 262144 tokens")),
    false,
    "the probe must not report the detected value as the applied window",
  );
});

test("explicit detect started before a /lumo-plan selection keeps that selection", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const detectPromise = session.runCommand("detect");
  await h.waitFor(() => h.fetchCalls.length === 1, "explicit probe started");
  await session.runCommand("512k");
  assert.equal(h.state().selected, 524288);
  assert.equal(session.lumoContextWindow(), 524288);

  pending.resolve(limitResponse(262144));
  await detectPromise;

  const state = h.state();
  assert.equal(state.selected, 524288, "selection made while explicit detect is in flight must be kept");
  assert.equal(typeof state.selectedAt, "string");
  assert.equal(state.detected, 262144, "probe result is recorded as detected");
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 524288);
  assert.ok(
    session.notifications.some((entry) =>
      entry.message.includes("keeping your explicit /lumo-plan choice of 524288 tokens"),
    ),
  );
});

test("menu Detect started before a /lumo-plan selection keeps that selection", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);
  const ctx = session.ctx({
    hasUI: true,
    select: (_prompt, labels) => labels.find((label) => label.startsWith("Detect now")),
  });

  const menuPromise = session.runCommand("", ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "menu probe started");
  await session.runCommand("512k");
  assert.equal(h.state().selected, 524288);

  pending.resolve(limitResponse(262144));
  await menuPromise;

  const state = h.state();
  assert.equal(state.selected, 524288, "selection made while menu Detect is in flight must be kept");
  assert.equal(typeof state.selectedAt, "string");
  assert.equal(state.detected, 262144);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 524288);
  assert.ok(
    session.notifications.some((entry) =>
      entry.message.includes("keeping your explicit /lumo-plan choice of 524288 tokens"),
    ),
  );
});

test("re-affirming the same value during an explicit detect keeps the selection and persists refreshed selectedAt", async (t) => {
  const oldTimestamp = "2020-01-01T00:00:00.000Z";
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key" },
    state: { selected: 524288, selectedAt: oldTimestamp, updatedAt: oldTimestamp },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const detectPromise = session.runCommand("detect");
  await h.waitFor(() => h.fetchCalls.length === 1, "explicit probe started");

  await session.runCommand("512k");
  const duringProbe = h.state();
  assert.equal(duringProbe.selected, 524288);
  assert.notEqual(duringProbe.selectedAt, oldTimestamp, "re-affirming refreshes selectedAt");
  assert.ok(Number.isFinite(Date.parse(duringProbe.selectedAt)));
  assert.equal(duringProbe.updatedAt, duringProbe.selectedAt);

  pending.resolve(limitResponse(262144));
  await detectPromise;

  const state = h.state();
  assert.equal(state.selected, 524288, "the re-affirmed selection must survive the probe");
  assert.equal(state.selectedAt, duringProbe.selectedAt, "the refreshed selectedAt is persisted");
  assert.equal(state.detected, 262144, "the probe result is still recorded as detected");
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 524288);
  assert.ok(
    session.notifications.some((entry) =>
      entry.message.includes("keeping your explicit /lumo-plan choice of 524288 tokens"),
    ),
  );
});

test("re-affirming the same value during a background probe keeps the selection and persists it", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe started");

  await session.runCommand("512k");
  const firstSelection = h.state();
  assert.equal(firstSelection.selected, 524288);
  assert.ok(Number.isFinite(Date.parse(firstSelection.selectedAt)));
  assert.equal(session.providers.length, 2);

  await session.runCommand("512k");
  const reaffirmed = h.state();
  assert.equal(reaffirmed.selected, 524288);
  assert.ok(Number.isFinite(Date.parse(reaffirmed.selectedAt)));
  assert.ok(
    Date.parse(reaffirmed.selectedAt) >= Date.parse(firstSelection.selectedAt),
    "re-affirmation does not move selectedAt backwards",
  );
  assert.equal(session.providers.length, 3, "re-affirming persists and re-applies the selection");
  assert.equal(
    session.notifications.filter((entry) => entry.message.includes("set to 524288 tokens")).length,
    2,
    "both selections are reported",
  );

  pending.resolve(limitResponse(262144));
  await h.waitFor(
    () =>
      h.state()?.probeOutcome === "limit" &&
      session.notifications.some((entry) => entry.message.includes("keeping your explicit")),
    "background probe completion",
  );

  const state = h.state();
  assert.equal(state.selected, 524288, "the re-affirmed selection must survive the background probe");
  assert.equal(state.selectedAt, reaffirmed.selectedAt, "the refreshed selectedAt is persisted");
  assert.equal(state.detected, 262144);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 524288);
});

test("re-selecting the same value with no probe refreshes selectedAt and persists it", async (t) => {
  const oldTimestamp = "2020-01-01T00:00:00.000Z";
  const h = createHarness({
    state: { selected: 262144, selectedAt: oldTimestamp, updatedAt: oldTimestamp },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.providers.length, 1);

  await session.runCommand("256k");

  const state = h.state();
  assert.equal(state.selected, 262144);
  assert.notEqual(state.selectedAt, oldTimestamp, "re-affirming refreshes selectedAt");
  assert.ok(Number.isFinite(Date.parse(state.selectedAt)));
  assert.equal(state.updatedAt, state.selectedAt);
  assert.equal(session.providers.length, 2, "the re-affirmed selection is written and applied");
  assert.equal(session.lumoContextWindow(), 262144);
  assert.ok(session.notifications.some((entry) => entry.message.includes("set to 262144 tokens")));
  assert.equal(h.fetchCalls.length, 0, "no probe is started");
});

test("selecting a different value replaces the selection and refreshes selectedAt", async (t) => {
  const oldTimestamp = "2020-01-01T00:00:00.000Z";
  const h = createHarness({
    state: { selected: 524288, selectedAt: oldTimestamp, updatedAt: oldTimestamp },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.runCommand("256k");

  const state = h.state();
  assert.equal(state.selected, 262144);
  assert.notEqual(state.selectedAt, oldTimestamp);
  assert.equal(state.updatedAt, state.selectedAt);
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(h.fetchCalls.length, 0);
});

test("a legacy selection without selectedAt is still replaced by an explicit detect", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key" },
    state: { selected: 524288 },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.lumoContextWindow(), 524288);
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");

  const state = h.state();
  assert.equal(state.selected, undefined, "an untimestamped selection predates the probe");
  assert.equal(state.selectedAt, undefined);
  assert.equal(state.detected, 262144);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 262144);
});

test("re-affirming a legacy selection without selectedAt during a detect keeps it", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key" },
    state: { selected: 524288 },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const detectPromise = session.runCommand("detect");
  await h.waitFor(() => h.fetchCalls.length === 1, "explicit probe started");

  await session.runCommand("512k");
  assert.ok(Number.isFinite(Date.parse(h.state().selectedAt)), "re-affirming records selectedAt");

  pending.resolve(limitResponse(262144));
  await detectPromise;

  const state = h.state();
  assert.equal(state.selected, 524288);
  assert.equal(state.detected, 262144);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 524288);
});

test("an explicit detect may replace a timestamped selection that predates the probe", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key" },
    state: { selected: 524288, selectedAt: "2026-12-20T00:00:00.000Z" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");

  const state = h.state();
  assert.equal(state.selected, undefined, "a selection made before the probe starts may be replaced");
  assert.equal(state.selectedAt, undefined);
  assert.equal(state.detected, 262144);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 262144);
});

test("message_end still drops a timestamped contradicting selection (real request overflow)", async (t) => {
  const h = createHarness({
    state: { selected: 524288, selectedAt: "2026-12-21T12:00:00.000Z" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.emit(
    "message_end",
    messageEnd({ model: "lumo-max", errorMessage: limitBody(262144) }),
  );

  const state = h.state();
  assert.equal(state.selected, undefined, "a real failed request may drop a contradicting selection");
  assert.equal(state.selectedAt, undefined);
  assert.equal(state.detected, 262144);
  assert.equal(session.lumoContextWindow(), 262144);
  assert.ok(session.notifications.some((entry) => entry.message.includes("learned from the API error")));
});
