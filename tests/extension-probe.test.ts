import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { createHarness, limitResponse } from "./helpers/extension-harness.ts";

function authorizationOf(h: ReturnType<typeof createHarness>): string | undefined {
  const call = h.fetchCalls[h.fetchCalls.length - 1];
  return (call?.init.headers as Record<string, string> | undefined)?.Authorization;
}

test("probe API key prefers the stored /login credential over LUMO_API_KEY", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: "stored-key" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(authorizationOf(h), "Bearer stored-key");
});

test("probe API key falls back to LUMO_API_KEY when no credential is stored", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "env-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(authorizationOf(h), "Bearer env-key");
});

test("probe API key skips instead of falling back to LUMO_API_KEY when the stored credential is OAuth", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "oauth", refresh: "r", access: "a", expires: 123 } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");
  assert.equal(
    h.fetchCalls.length,
    0,
    "a stored non-api_key credential owns the provider; env fallback must not be used",
  );
  assert.equal(h.stateFileExists(), false, "skipping must not persist a probe outcome");
  assert.equal(h.state()?.probeOutcome, undefined);
  assert.ok(
    h.logs.some((line) => line.includes("probe skipped:") && /type: oauth/.test(line)),
    "the skip detail names the stored credential type",
  );
  const last = session.notifications[session.notifications.length - 1];
  assert.equal(last.kind, "error");
  assert.match(last.message, /not an API key/i);
  assert.match(last.message, /type: oauth/);
});

test("probe API key does not fall back when the stored api_key has an empty key", async (t) => {
  const h = createHarness({
    auth: { lumo: { type: "api_key", key: "" } },
    env: { LUMO_API_KEY: "env-key" },
  });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");
  assert.equal(h.fetchCalls.length, 0, "an empty stored key owns the provider and must not use env fallback");
  assert.equal(h.stateFileExists(), false, "skipping must not persist a probe outcome");
  assert.equal(h.state()?.probeOutcome, undefined);
  assert.ok(
    h.logs.some((line) => /stored \/login API key is empty/.test(line)),
    "a clear skip reason is logged",
  );
  const last = session.notifications[session.notifications.length - 1];
  assert.equal(last.kind, "error");
  assert.match(last.message, /skipped/);
});

test("probe API key falls back to the environment when auth.json is corrupt", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "env-key" } });
  t.after(() => h.cleanup());
  writeFileSync(h.authPath, "{ not valid json", "utf8");
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");
  assert.equal(authorizationOf(h), "Bearer env-key");
});

test("probe API key ignores a blank LUMO_API_KEY and skips probing", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "   " } });
  t.after(() => h.cleanup());
  const session = h.newSession();

  await session.runCommand("detect");
  assert.equal(h.fetchCalls.length, 0);
  const last = session.notifications[session.notifications.length - 1];
  assert.equal(last.kind, "error");
  assert.match(last.message, /no Lumo API key/);
});

test("background probe with no API key is skipped without writing state or fetching", async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.setFetchHandler(() => limitResponse(262144));

  await session.emit("session_start", { type: "session_start", reason: "startup" });
  for (let index = 0; index < 5; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.stateFileExists(), false);
  assert.equal(session.providers.length, 1);
  assert.equal(session.notifications.length, 0);
});

test("stored credential written after startup is picked up by an explicit detect", async (t) => {
  const h = createHarness({ env: { LUMO_API_KEY: "env-key" } });
  t.after(() => h.cleanup());
  const session = h.newSession();
  h.writeAuth({ lumo: { type: "api_key", key: "new-login-key" } });
  h.setFetchHandler(() => limitResponse(262144));

  await session.runCommand("detect");
  assert.equal(authorizationOf(h), "Bearer new-login-key");
});
