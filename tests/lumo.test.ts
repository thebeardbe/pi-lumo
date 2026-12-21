import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  APERTUS_CONTEXT_WINDOW,
  buildProviderConfig,
  clearContextWindow,
  DEFAULT_LUMO_CONTEXT_WINDOW,
  ENV_CONTEXT_WINDOW,
  learnContextWindow,
  LUMO_BASE_URL,
  parseContextLimit,
  parseContextWindowValue,
  parsePlanCommand,
  PLAN_CHOICES,
  probeContextLimit,
  PROBE_MODEL,
  PROBE_TOKENS,
  readState,
  resolveContextWindow,
  selectContextWindow,
  writeState,
  type LumoState,
} from "../src/lumo-core.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-lumo-test-"));
}

// ---------------------------------------------------------------------------
// Provider registration
// ---------------------------------------------------------------------------

test("registers the official Lumo API with the three chat models", () => {
  const config = buildProviderConfig(DEFAULT_LUMO_CONTEXT_WINDOW);
  assert.equal(config.name, "Proton Lumo");
  assert.equal(config.baseUrl, LUMO_BASE_URL);
  assert.equal(config.baseUrl, "https://lumo-api.proton.me/v1");
  assert.equal(config.api, "openai-completions");
  assert.equal(config.apiKey, "$LUMO_API_KEY");
  assert.deepEqual(
    (config.models ?? []).map((model) => model.id),
    ["lumo-lite", "lumo-max", "apertus-15"],
  );
});

test("lumo tiers follow the supplied context window, apertus stays enforced", () => {
  const byId = new Map((buildProviderConfig(262144).models ?? []).map((model) => [model.id, model]));
  assert.equal(byId.get("lumo-lite")?.contextWindow, 262144);
  assert.equal(byId.get("lumo-max")?.contextWindow, 262144);
  assert.equal(byId.get("apertus-15")?.contextWindow, APERTUS_CONTEXT_WINDOW);
  assert.equal(APERTUS_CONTEXT_WINDOW, 131072);
  assert.equal(DEFAULT_LUMO_CONTEXT_WINDOW, 524288);
});

test("rejects a context window outside the sane range", () => {
  assert.throws(() => buildProviderConfig(10));
  assert.throws(() => buildProviderConfig(Number.NaN));
});

test("every model carries the verified compat flags and shared shape", () => {
  for (const model of buildProviderConfig(DEFAULT_LUMO_CONTEXT_WINDOW).models ?? []) {
    assert.equal(model.type, "chat");
    if (model.type === "chat") assert.equal(model.maxTokens, 32768);
    assert.deepEqual(model.input, ["text", "image"]);
    assert.deepEqual(model.compat, {
      maxTokensField: "max_tokens",
      supportsStore: false,
      supportsLongCacheRetention: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
    });
  }
});

test("lumo tiers expose reasoning levels, apertus offers none", () => {
  const byId = new Map((buildProviderConfig(DEFAULT_LUMO_CONTEXT_WINDOW).models ?? []).map((model) => [model.id, model]));
  const lite = byId.get("lumo-lite");
  assert.equal(lite?.type === "chat" && lite.reasoning, true);
  assert.deepEqual(lite?.type === "chat" && lite.thinkingLevelMap, {
    off: "none",
    minimal: null,
    low: null,
    medium: "medium",
    high: "high",
    max: "max",
  });
  const apertus = byId.get("apertus-15");
  assert.equal(apertus?.type === "chat" && apertus.reasoning, false);
});

test("costs are the euro credit rates and apertus is zero", () => {
  const byId = new Map((buildProviderConfig(DEFAULT_LUMO_CONTEXT_WINDOW).models ?? []).map((model) => [model.id, model]));
  assert.deepEqual(byId.get("lumo-lite")?.cost, { input: 0.25, output: 1, cacheRead: 0.03, cacheWrite: 0 });
  assert.deepEqual(byId.get("lumo-max")?.cost, { input: 1.5, output: 5, cacheRead: 0.3, cacheWrite: 0 });
  assert.deepEqual(byId.get("apertus-15")?.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

// ---------------------------------------------------------------------------
// Error parsing
// ---------------------------------------------------------------------------

test("parses the enforced limit from Lumo's overflow error", () => {
  assert.equal(
    parseContextLimit(
      `400: {"message":"This model's maximum context length is 524288 tokens. However, your prompt contains at least 524289 input tokens, which exceeds this limit even without any output tokens. Please reduce the length of the input prompt. (parameter=input_tokens, value=524289)","type":"BadRequestError"}`,
    ),
    524288,
  );
  assert.equal(parseContextLimit("This model's maximum context length is 131072 tokens."), 131072);
  assert.equal(parseContextLimit("maximum context length is 1,048,576 tokens"), 1048576);
});

test("ignores error text that does not name a context limit", () => {
  assert.equal(parseContextLimit(undefined), undefined);
  assert.equal(parseContextLimit(""), undefined);
  assert.equal(parseContextLimit("429 rate limited"), undefined);
  assert.equal(parseContextLimit("maximum context length is many tokens"), undefined);
  assert.equal(parseContextLimit("maximum context length is 12 tokens"), undefined);
});

// ---------------------------------------------------------------------------
// Resolution and precedence
// ---------------------------------------------------------------------------

test("precedence is selected over env over detected over default", () => {
  const empty: LumoState = {};
  assert.deepEqual(resolveContextWindow(empty, undefined), {
    contextWindow: DEFAULT_LUMO_CONTEXT_WINDOW,
    source: "default",
  });
  assert.deepEqual(resolveContextWindow({ detected: 262144 }, undefined), {
    contextWindow: 262144,
    source: "detected",
  });
  assert.deepEqual(resolveContextWindow({ detected: 262144 }, "131072"), {
    contextWindow: 131072,
    source: "env",
  });
  assert.deepEqual(resolveContextWindow({ detected: 262144, selected: 524288 }, "131072"), {
    contextWindow: 524288,
    source: "selected",
  });
});

test("invalid env values are ignored with a log line", () => {
  assert.equal(parseContextWindowValue(undefined), undefined);
  assert.equal(parseContextWindowValue(""), undefined);
  assert.equal(parseContextWindowValue("not-a-number"), undefined);
  assert.equal(parseContextWindowValue("-5"), undefined);
  assert.equal(parseContextWindowValue("262144"), 262144);
  assert.deepEqual(resolveContextWindow({ detected: 262144 }, "nonsense"), {
    contextWindow: 262144,
    source: "detected",
  });
});

test("learning a limit drops a contradicting explicit selection", () => {
  const selected = selectContextWindow({}, 524288);
  assert.equal(selected.changed, true);
  const learned = learnContextWindow(selected.state, 262144);
  assert.equal(learned.changed, true);
  assert.equal(learned.state.detected, 262144);
  assert.equal(learned.state.selected, undefined);
  assert.deepEqual(resolveContextWindow(learned.state, undefined), {
    contextWindow: 262144,
    source: "detected",
  });
});

test("learning the same limit twice is a no-op, keeping a matching selection", () => {
  const selected = selectContextWindow({}, 262144);
  const same = learnContextWindow(selected.state, 262144);
  assert.equal(same.changed, false);
  assert.equal(same.state.selected, 262144);
  const detected = learnContextWindow({ detected: 131072 }, 131072);
  assert.equal(detected.changed, false);
});

test("selecting the same value again is a no-op, auto clears both fields", () => {
  const once = selectContextWindow({}, 262144);
  assert.equal(selectContextWindow(once.state, 262144).changed, false);
  const cleared = clearContextWindow({ ...once.state, detected: 131072 });
  assert.equal(cleared.changed, true);
  assert.equal(cleared.state.selected, undefined);
  assert.equal(cleared.state.detected, undefined);
  assert.equal(clearContextWindow({}).changed, false);
});

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

test("state file round-trips and ignores unknown fields", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "nested", "lumo.json");
    assert.deepEqual(readState(path), {});
    assert.equal(writeState(path, { selected: 262144, detected: 131072, updatedAt: "2026-12-21T00:00:00.000Z" }), true);
    assert.deepEqual(readState(path), { selected: 262144, detected: 131072, updatedAt: "2026-12-21T00:00:00.000Z" });

    writeFileSync(path, JSON.stringify({ selected: "huge", detected: 262144, extra: true }));
    assert.deepEqual(readState(path), { detected: 262144 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("corrupt state files are treated as empty instead of throwing", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "lumo.json");
    writeFileSync(path, "{ not json");
    assert.deepEqual(readState(path), {});
    writeFileSync(path, "[1,2,3]");
    assert.deepEqual(readState(path), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// /lumo-plan arguments
// ---------------------------------------------------------------------------

test("parses every documented /lumo-plan argument", () => {
  assert.deepEqual(parsePlanCommand(""), { action: "menu" });
  assert.deepEqual(parsePlanCommand("  "), { action: "menu" });
  assert.deepEqual(parsePlanCommand("status"), { action: "status" });
  assert.deepEqual(parsePlanCommand("auto"), { action: "auto" });
  assert.deepEqual(parsePlanCommand("detect"), { action: "detect" });
  assert.deepEqual(parsePlanCommand("512k"), { action: "set", value: 524288 });
  assert.deepEqual(parsePlanCommand("256k"), { action: "set", value: 262144 });
  assert.deepEqual(parsePlanCommand("128k"), { action: "set", value: 131072 });
  assert.deepEqual(parsePlanCommand("200000"), { action: "set", value: 200000 });
  assert.deepEqual(parsePlanCommand(" 256K "), { action: "set", value: 262144 });
  assert.throws(() => parsePlanCommand("bogus"));
  assert.throws(() => parsePlanCommand("5"));
});

test("menu choices cover the three plan tiers", () => {
  assert.deepEqual(
    PLAN_CHOICES.map((choice) => choice.value),
    [524288, 262144, 131072],
  );
});

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

function fakeFetch(response: { ok?: boolean; status?: number; body: string }): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return {
      ok: response.ok ?? false,
      status: response.status ?? 400,
      text: async () => response.body,
    } as Response;
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test("probe reads the limit out of an over-limit rejection", async () => {
  const body = JSON.stringify({
    error: {
      message:
        "This model's maximum context length is 262144 tokens. However, your prompt contains at least 262145 input tokens, which exceeds this limit even without any output tokens. (parameter=input_tokens, value=262145)",
      type: "BadRequestError",
      code: 400,
    },
  });
  const { fetchImpl, calls } = fakeFetch({ ok: false, status: 400, body });
  const result = await probeContextLimit("test-key", { fetchImpl, tokens: 3 });
  assert.deepEqual(result, { kind: "limit", contextWindow: 262144 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://lumo-api.proton.me/v1/chat/completions");
  const sent = JSON.parse(String(calls[0].init.body));
  assert.equal(sent.model, PROBE_MODEL);
  assert.equal(sent.max_tokens, 4);
  assert.equal(sent.reasoning_effort, "none");
  assert.ok(sent.messages[0].content.startsWith("Reply with OK."));
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer test-key");
});

test("probe of the default size sends roughly one token per pad", async () => {
  const { fetchImpl, calls } = fakeFetch({ ok: false, status: 400, body: "maximum context length is 524288 tokens" });
  await probeContextLimit("k", { fetchImpl });
  const sent = JSON.parse(String(calls[0].init.body));
  assert.equal(sent.messages[0].content.length, "Reply with OK.\n".length + PROBE_TOKENS * 2);
  assert.equal(PROBE_TOKENS, 5_000_000);
});

test("an accepted probe reports it instead of guessing", async () => {
  const { fetchImpl } = fakeFetch({ ok: true, status: 200, body: '{"choices":[]}' });
  const result = await probeContextLimit("k", { fetchImpl, tokens: 3 });
  assert.equal(result.kind, "accepted");
});

test("probe failures do not throw", async () => {
  const { fetchImpl: http500 } = fakeFetch({ ok: false, status: 500, body: "boom" });
  const failed = await probeContextLimit("k", { fetchImpl: http500, tokens: 3 });
  assert.equal(failed.kind, "failed");
  assert.match(failed.kind === "failed" ? failed.detail : "", /HTTP 500/);

  const throwing = (async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch;
  const thrown = await probeContextLimit("k", { fetchImpl: throwing, tokens: 3 });
  assert.equal(thrown.kind, "failed");
  assert.match(thrown.kind === "failed" ? thrown.detail : "", /network down/);
});
