import assert from "node:assert/strict";
import { test } from "node:test";

import {
  acceptedResponse,
  createHarness,
  deferred,
  errorResponse,
  limitResponse,
} from "./helpers/extension-harness.ts";

interface TrackedNotification {
  message: string;
  kind: string;
}

interface TrackedContext {
  notifications: TrackedNotification[];
  notifyAttempts: string[];
  ctx: any;
}

function trackingCtx(options: {
  hasUI?: boolean;
  notifyThrows?: boolean;
  select?: (prompt: string, labels: string[]) => string | undefined;
} = {}): TrackedContext {
  const hasUI = options.hasUI ?? true;
  const notifications: TrackedNotification[] = [];
  const notifyAttempts: string[] = [];
  const ctx = {
    hasUI,
    mode: hasUI ? "tui" : "print",
    cwd: process.cwd(),
    ui: {
      notify: (message: string, kind: string = "info") => {
        notifyAttempts.push(message);
        if (options.notifyThrows) throw new Error("session ended");
        notifications.push({ message, kind });
      },
      select: async (prompt: string, labels: string[]) =>
        options.select ? options.select(prompt, labels) : undefined,
    },
  };
  return { notifications, notifyAttempts, ctx };
}

const drainTicks = async (count = 10): Promise<void> => {
  for (let index = 0; index < count; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

function logsContaining(h: ReturnType<typeof createHarness>, text: string): string[] {
  return h.logs.filter((line) => line.includes(text));
}

function notificationsContaining(
  notifications: TrackedNotification[],
  text: string,
): TrackedNotification[] {
  return notifications.filter((entry) => entry.message.includes(text));
}

const APPLY_PREFIX = "context window for lumo-lite and lumo-max: ";

test("explicit /lumo-plan detect racing the background probe reports and applies once", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const background = trackingCtx();
  const explicit = trackingCtx();

  await session.emit("session_start", { type: "session_start", reason: "startup" }, background.ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe fetch");
  assert.equal(session.providers.length, 1);

  const detectPromise = session.runCommand("detect", explicit.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 1,
    "explicit caller joined the in-flight probe",
  );
  assert.equal(h.fetchCalls.length, 1, "explicit detect must reuse the in-flight probe");

  pending.resolve(limitResponse(262144));
  await detectPromise;
  await drainTicks();

  assert.equal(h.fetchCalls.length, 1);
  const state = h.state();
  assert.equal(state.detected, 262144);
  assert.equal(state.selected, undefined);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(session.providers.length, 2, "the provider is re-registered exactly once");

  const explicitDetected = notificationsContaining(explicit.notifications, "detected: 262144 tokens");
  assert.equal(explicitDetected.length, 1, "explicit caller reports the result exactly once");
  assert.equal(
    explicit.notifications.filter((entry) => entry.message.includes("Probing Lumo")).length,
    1,
  );
  assert.equal(background.notifications.length, 0, "background caller must stay quiet");
  assert.equal(background.notifyAttempts.length, 0, "background caller must not touch its stale context");

  assert.equal(
    logsContaining(h, "Lumo context window detected: 262144 tokens").length,
    0,
    "no duplicate detection log line",
  );
  assert.equal(
    logsContaining(h, `${APPLY_PREFIX}262144 (detected)`).length,
    1,
    "the new context window is applied exactly once",
  );
});

test("/lumo-plan menu Detect racing the background probe reports and applies once", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const background = trackingCtx();
  const menu = trackingCtx({
    select: (_prompt, labels) => labels.find((label) => label.startsWith("Detect now")),
  });

  await session.emit("session_start", { type: "session_start", reason: "startup" }, background.ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe fetch");

  const commandPromise = session.runCommand("", menu.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 1,
    "menu Detect joined the in-flight probe",
  );
  assert.equal(h.fetchCalls.length, 1, "menu Detect must reuse the in-flight probe");

  pending.resolve(limitResponse(131072));
  await commandPromise;
  await drainTicks();

  assert.equal(h.fetchCalls.length, 1);
  const state = h.state();
  assert.equal(state.detected, 131072);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 131072);
  assert.equal(session.providers.length, 2);

  assert.equal(menu.notifications.length, 1, "menu caller reports the result exactly once");
  assert.match(menu.notifications[0].message, /detected: 131072 tokens/);
  assert.equal(background.notifications.length, 0, "background caller must stay quiet");
  assert.equal(background.notifyAttempts.length, 0);
  assert.equal(logsContaining(h, "Lumo context window detected").length, 0);
  assert.equal(logsContaining(h, `${APPLY_PREFIX}131072 (detected)`).length, 1);
});

test("explicit detect racing a background probe with a stale session context emits no stale-session log", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const staleBackground = trackingCtx({ hasUI: true, notifyThrows: true });
  const explicit = trackingCtx();

  await session.emit(
    "session_start",
    { type: "session_start", reason: "startup" },
    staleBackground.ctx,
  );
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe fetch");

  const detectPromise = session.runCommand("detect", explicit.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 1,
    "explicit caller joined the in-flight probe",
  );

  pending.resolve(limitResponse(262144));
  await detectPromise;
  await drainTicks();

  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.state().detected, 262144);
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(session.providers.length, 2);

  assert.equal(
    notificationsContaining(explicit.notifications, "detected: 262144 tokens").length,
    1,
  );
  assert.equal(
    staleBackground.notifyAttempts.length,
    0,
    "the ended background session must not be notified",
  );
  assert.equal(
    logsContaining(h, "could not reach the session").length,
    0,
    "no stale-session fallback log line",
  );
  assert.equal(
    logsContaining(h, "Lumo context window detected").length,
    0,
    "no duplicate log line from the background caller",
  );
});

test("failed probe racing explicit detect is logged and reported exactly once by the explicit caller", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const background = trackingCtx();
  const explicit = trackingCtx();

  await session.emit("session_start", { type: "session_start", reason: "startup" }, background.ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe fetch");

  const detectPromise = session.runCommand("detect", explicit.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 1,
    "explicit caller joined the in-flight probe",
  );

  pending.resolve(errorResponse(500, "boom"));
  await detectPromise;
  await drainTicks();

  assert.equal(h.fetchCalls.length, 1);
  const state = h.state();
  assert.equal(state.probeOutcome, "failed");
  assert.equal(state.detected, undefined);
  assert.equal(session.lumoContextWindow(), 524288);
  assert.equal(session.providers.length, 2, "the failed probe is persisted and applied once");

  const explicitErrors = explicit.notifications.filter((entry) => entry.kind === "error");
  assert.equal(explicitErrors.length, 1);
  assert.match(explicitErrors[0].message, /context probe failed: HTTP 500: boom/);
  assert.equal(background.notifications.length, 0, "background caller must stay quiet");
  assert.equal(background.notifyAttempts.length, 0);

  assert.equal(
    logsContaining(h, "probe failed: HTTP 500: boom").length,
    1,
    "failure must be logged exactly once",
  );
  assert.equal(
    logsContaining(h, "Lumo context probe failed").length,
    0,
    "no duplicate fallback failure log from the background caller",
  );
  assert.equal(logsContaining(h, `${APPLY_PREFIX}524288 (default)`).length, 1);
});

test("accepted probe racing explicit detect is reported and persisted exactly once", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const background = trackingCtx();
  const explicit = trackingCtx();

  await session.emit("session_start", { type: "session_start", reason: "startup" }, background.ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe fetch");

  const detectPromise = session.runCommand("detect", explicit.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 1,
    "explicit caller joined the in-flight probe",
  );

  pending.resolve(acceptedResponse());
  await detectPromise;
  await drainTicks();

  assert.equal(h.fetchCalls.length, 1);
  const state = h.state();
  assert.equal(state.probeOutcome, "accepted");
  assert.equal(state.detected, undefined);
  assert.equal(session.lumoContextWindow(), 524288);
  assert.equal(session.providers.length, 2);

  assert.equal(
    notificationsContaining(explicit.notifications, "prompt was accepted").length,
    1,
    "explicit caller reports the accepted probe exactly once",
  );
  assert.equal(background.notifications.length, 0, "background caller must stay quiet");
  assert.equal(background.notifyAttempts.length, 0);
  assert.equal(
    logsContaining(h, "probe: a ").length,
    1,
    "the accepted probe detail is logged exactly once",
  );
  assert.equal(logsContaining(h, "Lumo probe: a ").length, 0, "no duplicate accepted log line");
});

test("background-only probe still reports exactly once", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const background = trackingCtx();
  await session.emit("session_start", { type: "session_start", reason: "startup" }, background.ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe fetch");
  assert.equal(background.notifications.length, 0, "nothing is reported before the probe resolves");

  pending.resolve(limitResponse(262144));
  await h.waitFor(
    () => h.state()?.probeOutcome === "limit" && background.notifications.length > 0,
    "background probe result",
  );
  await drainTicks();

  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.state().detected, 262144);
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(session.providers.length, 2);

  assert.equal(background.notifications.length, 1);
  assert.match(background.notifications[0].message, /detected: 262144 tokens/);
  assert.equal(logsContaining(h, "Lumo context window detected").length, 0);
  assert.equal(logsContaining(h, `${APPLY_PREFIX}262144 (detected)`).length, 1);
});

test("background-only failed probe is logged and reported exactly once", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const background = trackingCtx();
  await session.emit("session_start", { type: "session_start", reason: "startup" }, background.ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe fetch");

  pending.resolve(errorResponse(500, "boom"));
  await h.waitFor(
    () => h.state()?.probeOutcome === "failed" && background.notifications.length > 0,
    "background failed probe result",
  );
  await drainTicks();

  assert.equal(h.fetchCalls.length, 1);
  assert.equal(session.lumoContextWindow(), 524288);
  assert.equal(session.providers.length, 2);

  assert.equal(background.notifications.length, 1);
  assert.equal(background.notifications[0].kind, "error");
  assert.match(background.notifications[0].message, /context probe failed: HTTP 500: boom/);
  assert.equal(logsContaining(h, "probe failed: HTTP 500: boom").length, 1);
  assert.equal(logsContaining(h, "Lumo context probe failed").length, 0);
  assert.equal(logsContaining(h, `${APPLY_PREFIX}524288 (default)`).length, 1);
});

test("two concurrent explicit /lumo-plan detect calls with UI each get one notification and apply once", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const first = trackingCtx();
  const second = trackingCtx();

  const firstPromise = session.runCommand("detect", first.ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "first explicit probe fetch");
  const secondPromise = session.runCommand("detect", second.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 1,
    "second explicit caller joined the probe",
  );
  assert.equal(h.fetchCalls.length, 1, "the second caller reuses the in-flight probe");
  assert.equal(h.stateFileExists(), false, "nothing is persisted before the probe resolves");

  pending.resolve(limitResponse(262144));
  await Promise.all([firstPromise, secondPromise]);
  await drainTicks();

  assert.equal(h.fetchCalls.length, 1);
  const state = h.state();
  assert.equal(state.detected, 262144);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(session.providers.length, 2, "the result is applied exactly once");

  assert.equal(notificationsContaining(first.notifications, "detected: 262144 tokens").length, 1);
  assert.equal(notificationsContaining(second.notifications, "detected: 262144 tokens").length, 1);
  assert.equal(
    first.notifications.filter((entry) => entry.message.includes("Probing Lumo")).length,
    1,
  );
  assert.equal(
    second.notifications.filter((entry) => entry.message.includes("Probing Lumo")).length,
    1,
  );
  assert.equal(logsContaining(h, `${APPLY_PREFIX}262144 (detected)`).length, 1);
  assert.equal(logsContaining(h, "Lumo context window detected").length, 0);
});

test("two concurrent explicit detect calls without UI each get one stderr result line and apply once", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const first = trackingCtx({ hasUI: false });
  const second = trackingCtx({ hasUI: false });

  const firstPromise = session.runCommand("detect", first.ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "first explicit probe fetch");
  const secondPromise = session.runCommand("detect", second.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 1,
    "second explicit caller joined the probe",
  );
  assert.equal(h.fetchCalls.length, 1);

  pending.resolve(limitResponse(262144));
  await Promise.all([firstPromise, secondPromise]);
  await drainTicks();

  const state = h.state();
  assert.equal(state.detected, 262144);
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(session.providers.length, 2, "the result is applied exactly once");

  const resultLines = h.logs.filter(
    (line) => line === "[pi-lumo] Lumo context window detected: 262144 tokens",
  );
  assert.equal(resultLines.length, 2, "one stderr result line per explicit caller");
  assert.equal(logsContaining(h, `${APPLY_PREFIX}262144 (detected)`).length, 0);
  assert.equal(first.notifications.length, 0);
  assert.equal(second.notifications.length, 0);
});

test("two explicit callers joining an in-flight background probe each report once and apply once", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const background = trackingCtx();
  const first = trackingCtx();
  const second = trackingCtx();

  await session.emit("session_start", { type: "session_start", reason: "startup" }, background.ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe fetch");

  const firstPromise = session.runCommand("detect", first.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 1,
    "first explicit caller joined",
  );
  const secondPromise = session.runCommand("detect", second.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 2,
    "second explicit caller joined",
  );
  assert.equal(h.fetchCalls.length, 1, "both explicit callers reuse the background probe");

  pending.resolve(limitResponse(262144));
  await Promise.all([firstPromise, secondPromise]);
  await drainTicks();

  assert.equal(h.fetchCalls.length, 1);
  const state = h.state();
  assert.equal(state.detected, 262144);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(session.providers.length, 2, "the result is applied exactly once");

  assert.equal(notificationsContaining(first.notifications, "detected: 262144 tokens").length, 1);
  assert.equal(notificationsContaining(second.notifications, "detected: 262144 tokens").length, 1);
  assert.equal(background.notifications.length, 0, "background caller must stay quiet");
  assert.equal(background.notifyAttempts.length, 0);
  assert.equal(logsContaining(h, `${APPLY_PREFIX}262144 (detected)`).length, 1);
  assert.equal(logsContaining(h, "Lumo context window detected").length, 0);
});

test("two explicit callers without UI joining a background probe each get one stderr line", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const background = trackingCtx({ hasUI: false });
  const first = trackingCtx({ hasUI: false });
  const second = trackingCtx({ hasUI: false });

  await session.emit("session_start", { type: "session_start", reason: "startup" }, background.ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "background probe fetch");

  const firstPromise = session.runCommand("detect", first.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 1,
    "first explicit caller joined",
  );
  const secondPromise = session.runCommand("detect", second.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 2,
    "second explicit caller joined",
  );
  assert.equal(h.fetchCalls.length, 1);

  pending.resolve(limitResponse(262144));
  await Promise.all([firstPromise, secondPromise]);
  await drainTicks();

  const state = h.state();
  assert.equal(state.detected, 262144);
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(session.providers.length, 2, "the result is applied exactly once");

  const resultLines = h.logs.filter(
    (line) => line === "[pi-lumo] Lumo context window detected: 262144 tokens",
  );
  assert.equal(
    resultLines.length,
    2,
    "exactly one stderr result line per explicit caller and none from the background caller",
  );
  assert.equal(logsContaining(h, `${APPLY_PREFIX}262144 (detected)`).length, 0);
  assert.equal(background.notifications.length, 0);
  assert.equal(first.notifications.length, 0);
  assert.equal(second.notifications.length, 0);
});

test("menu Detect joining an in-flight explicit detect reports once and applies once", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const explicit = trackingCtx();
  const menu = trackingCtx({
    select: (_prompt, labels) => labels.find((label) => label.startsWith("Detect now")),
  });

  const detectPromise = session.runCommand("detect", explicit.ctx);
  await h.waitFor(() => h.fetchCalls.length === 1, "explicit probe fetch");

  const menuPromise = session.runCommand("", menu.ctx);
  await h.waitFor(
    () => logsContaining(h, "context window probe already running").length === 1,
    "menu Detect joined the in-flight explicit probe",
  );
  assert.equal(h.fetchCalls.length, 1, "menu Detect reuses the in-flight explicit probe");

  pending.resolve(limitResponse(131072));
  await Promise.all([detectPromise, menuPromise]);
  await drainTicks();

  const state = h.state();
  assert.equal(state.detected, 131072);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 131072);
  assert.equal(session.providers.length, 2, "the result is applied exactly once");

  assert.equal(notificationsContaining(explicit.notifications, "detected: 131072 tokens").length, 1);
  assert.equal(notificationsContaining(menu.notifications, "detected: 131072 tokens").length, 1);
  assert.equal(menu.notifications.length, 1, "menu Detect sends only its result notification");
  assert.equal(logsContaining(h, `${APPLY_PREFIX}131072 (detected)`).length, 1);
  assert.equal(logsContaining(h, "Lumo context window detected").length, 0);
});
