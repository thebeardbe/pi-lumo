import assert from "node:assert/strict";
import { test } from "node:test";

import { acceptedResponse, createHarness, deferred, limitResponse } from "./helpers/extension-harness.ts";

test("/lumo-plan status reports the effective window, source and apertus window", async (t) => {
  const h = createHarness({ state: { selected: 262144 } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.lumoContextWindow(), 262144);

  await session.runCommand("status");
  const messages = session.notifications.map((entry) => entry.message);
  assert.ok(messages.some((message) => message.includes("Lumo context window: 262144 tokens (selected)")));
  assert.ok(messages.some((message) => message.includes("apertus-15: 131072 tokens")));
  assert.ok(messages.some((message) => message.includes(h.statePath)));
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(session.providers.length, 1);
});

test("/lumo-plan 256k selects the plan value, persists it and re-registers the provider", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.lumoContextWindow(), 524288);
  assert.equal(session.providers.length, 1);

  await session.runCommand("256k");
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(session.providers.length, 2);
  assert.ok(session.providers.every((entry) => entry.id === "lumo"));
  const state = h.state();
  assert.equal(state.selected, 262144);
  assert.equal(typeof state.updatedAt, "string");
  assert.ok(Number.isFinite(Date.parse(state.updatedAt)));
  assert.ok(session.notifications.some((entry) => entry.message.includes("set to 262144 tokens")));
});

test("/lumo-plan raw token counts set the window", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.runCommand("200000");
  assert.equal(session.lumoContextWindow(), 200000);
  assert.equal(h.state().selected, 200000);

  await session.runCommand("1024");
  assert.equal(session.lumoContextWindow(), 1024);
  assert.equal(h.state().selected, 1024);
});

test("/lumo-plan rejects unknown and out-of-range arguments with an error notification", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();

  for (const argument of ["bogus", "5", "1023", "10000001", "1.5"]) {
    await session.runCommand(argument);
    const last = session.notifications[session.notifications.length - 1];
    assert.equal(last.kind, "error", `expected an error for ${argument}`);
    assert.ok(last.message.includes(argument));
  }
  assert.equal(session.providers.length, 1);
  assert.equal(h.stateFileExists(), false);
  assert.equal(h.fetchCalls.length, 0);
});

test("/lumo-plan auto clears selection, detected value and probe markers before probing", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key" },
    state: {
      selected: 524288,
      detected: 131072,
      probedAt: "2026-12-20T00:00:00.000Z",
      probeOutcome: "failed",
      updatedAt: "2026-12-20T00:00:00.000Z",
    },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.lumoContextWindow(), 524288);

  const pending = deferred<Response>();
  h.setFetchHandler(() => pending.promise);

  const commandPromise = session.runCommand("auto");
  await h.waitFor(() => h.fetchCalls.length === 1, "auto probe fetch");

  const duringProbe = h.state();
  assert.equal(duringProbe.selected, undefined);
  assert.equal(duringProbe.detected, undefined);
  assert.equal(duringProbe.probedAt, undefined);
  assert.equal(duringProbe.probeOutcome, undefined);
  assert.equal(typeof duringProbe.updatedAt, "string");

  pending.resolve(limitResponse(262144));
  await commandPromise;

  const afterProbe = h.state();
  assert.equal(afterProbe.selected, undefined);
  assert.equal(afterProbe.detected, 262144);
  assert.equal(afterProbe.probeOutcome, "limit");
  assert.ok(Number.isFinite(Date.parse(afterProbe.probedAt)));
  assert.equal(session.lumoContextWindow(), 262144);
  assert.ok(session.notifications.some((entry) => entry.message.includes("detected: 262144 tokens")));
});

test("/lumo-plan detect probes even after an accepted probe and applies the result", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key" },
    state: { probeOutcome: "accepted", probedAt: new Date().toISOString() },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.state().detected, 262144);
  assert.equal(h.state().probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 262144);
});

test("/lumo-plan detect skips safely when no API key is available", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.runCommand("detect");
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(session.providers.length, 1);
  assert.equal(h.stateFileExists(), false);
  const last = session.notifications[session.notifications.length - 1];
  assert.equal(last.kind, "error");
  assert.match(last.message, /no Lumo API key/);
});

test("/lumo-plan with no argument and no UI prints status and usage hint", async (t) => {
  const h = createHarness({ state: { selected: 262144 } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  const ctx = session.ctx({ hasUI: false });

  await session.runCommand("", ctx);
  assert.ok(h.logs.some((line) => line.includes("Lumo context window: 262144 tokens (selected)")));
  assert.ok(h.logs.some((line) => line.includes("run /lumo-plan 512k|256k|128k|auto|detect to change")));
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.state().selected, 262144);
});

test("/lumo-plan menu offers auto, the three tiers and detect, and applies a tier choice", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();
  let offered: string[] = [];
  let prompt = "";
  const ctx = session.ctx({
    hasUI: true,
    select: (selectPrompt, labels) => {
      prompt = selectPrompt;
      offered = labels;
      return labels.find((label) => label.includes("256k"));
    },
  });

  await session.runCommand("", ctx);
  assert.match(prompt, /Lumo context window/);
  assert.equal(offered.length, 5);
  assert.ok(offered[0].startsWith("Auto:"));
  assert.ok(offered[1].includes("512k"));
  assert.ok(offered[2].includes("256k"));
  assert.ok(offered[3].includes("128k"));
  assert.ok(offered[4].startsWith("Detect now"));
  assert.equal(h.state().selected, 262144);
  assert.equal(session.lumoContextWindow(), 262144);
  assert.equal(h.fetchCalls.length, 0);
});

test("/lumo-plan menu auto clears state and probes", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key" },
    state: { selected: 524288, detected: 262144 },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(131072));
  const ctx = session.ctx({
    hasUI: true,
    select: (_prompt, labels) => labels.find((label) => label.startsWith("Auto:")),
  });

  await session.runCommand("", ctx);
  assert.equal(h.fetchCalls.length, 1);
  const state = h.state();
  assert.equal(state.selected, undefined);
  assert.equal(state.detected, 131072);
  assert.equal(state.probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 131072);
});

test("/lumo-plan menu detect applies the probe result over a contradicting selection", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key" },
    state: { selected: 524288 },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));
  const ctx = session.ctx({
    hasUI: true,
    select: (_prompt, labels) => labels.find((label) => label.startsWith("Detect now")),
  });

  await session.runCommand("", ctx);
  assert.equal(h.fetchCalls.length, 1);
  const state = h.state();
  assert.equal(state.selected, undefined);
  assert.equal(state.detected, 262144);
  assert.equal(session.lumoContextWindow(), 262144);
});

test("/lumo-plan menu cancellation changes nothing", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();
  const ctx = session.ctx({ hasUI: true, select: () => undefined });

  await session.runCommand("", ctx);
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(session.providers.length, 1);
  assert.equal(h.stateFileExists(), false);
});

test("LUMO_CONTEXT_WINDOW overrides the default and stays over a learned value", async (t) => {
  const h = createHarness({
    env: { LUMO_API_KEY: "test-key", LUMO_CONTEXT_WINDOW: "262144" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.lumoContextWindow(), 262144);
  h.setFetchHandler(() => limitResponse(131072));

  await session.runCommand("status");
  assert.ok(session.notifications.some((entry) => entry.message.includes("(env)")));

  await session.runCommand("detect");
  assert.equal(h.state().detected, 131072);
  assert.equal(h.state().probeOutcome, "limit");
  assert.equal(session.lumoContextWindow(), 262144, "env must still win over detected");
  assert.ok(
    session.notifications.some(
      (entry) =>
        entry.kind === "error" &&
        entry.message.includes("LUMO_CONTEXT_WINDOW=262144") &&
        entry.message.includes("overrides the 131072"),
    ),
  );
});

test("an explicit selection wins over LUMO_CONTEXT_WINDOW", async (t) => {
  const h = createHarness({ env: { LUMO_CONTEXT_WINDOW: "131072" }, state: { selected: 524288 } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.lumoContextWindow(), 524288);
  await session.runCommand("status");
  assert.ok(session.notifications.some((entry) => entry.message.includes("(selected)")));
});

test("an invalid LUMO_CONTEXT_WINDOW is logged and ignored at startup", async (t) => {
  const h = createHarness({ env: { LUMO_CONTEXT_WINDOW: "bogus" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  assert.equal(session.lumoContextWindow(), 524288);
  assert.ok(h.logs.some((line) => line.includes("ignoring LUMO_CONTEXT_WINDOW=\"bogus\"")));
  await session.runCommand("status");
  assert.ok(session.notifications.some((entry) => entry.message.includes("(default)")));
});

test("an accepted probe is persisted without changing the window", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "test-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => acceptedResponse());

  await session.runCommand("detect");
  const state = h.state();
  assert.equal(state.probeOutcome, "accepted");
  assert.equal(state.detected, undefined);
  assert.equal(state.selected, undefined);
  assert.ok(Number.isFinite(Date.parse(state.probedAt)));
  assert.equal(session.lumoContextWindow(), 524288);
  assert.ok(session.notifications.some((entry) => entry.message.includes("prompt was accepted")));
});
