import assert from "node:assert/strict";
import { test } from "node:test";

import {
  APERTUS_CONTEXT_WINDOW,
  APERTUS_MODEL,
  buildProviderConfig,
  DEFAULT_LUMO_CONTEXT_WINDOW,
  LUMO_BASE_URL,
  LUMO_LITE_MODEL,
  LUMO_MAX_MODEL,
  MAX_CONTEXT_WINDOW,
  MAX_OUTPUT_TOKENS,
  MIN_CONTEXT_WINDOW,
} from "../src/lumo-core.ts";

const modelsOf = (contextWindow = DEFAULT_LUMO_CONTEXT_WINDOW): any[] =>
  (buildProviderConfig(contextWindow).models ?? []) as any[];

const byId = (contextWindow = DEFAULT_LUMO_CONTEXT_WINDOW): Map<string, any> =>
  new Map(modelsOf(contextWindow).map((model) => [model.id, model]));

test("registers the official Lumo API provider shape and model ids", () => {
  const config = buildProviderConfig(DEFAULT_LUMO_CONTEXT_WINDOW);
  assert.equal(config.name, "Proton Lumo");
  assert.equal(config.baseUrl, LUMO_BASE_URL);
  assert.equal(config.baseUrl, "https://lumo-api.proton.me/v1");
  assert.equal(config.api, "openai-completions");
  assert.equal(config.apiKey, "$LUMO_API_KEY");
  assert.deepEqual(
    (config.models ?? []).map((model) => model.id),
    [LUMO_LITE_MODEL, LUMO_MAX_MODEL, APERTUS_MODEL],
  );
  assert.deepEqual(
    (config.models ?? []).map((model) => model.id),
    ["lumo-lite", "lumo-max", "apertus-15"],
  );
});

test("lumo tiers take the supplied context window while apertus stays fixed at 131072", () => {
  for (const contextWindow of [1024, 131072, 262144, 524288, 1_000_000]) {
    const map = byId(contextWindow);
    assert.equal(map.get("lumo-lite").contextWindow, contextWindow);
    assert.equal(map.get("lumo-max").contextWindow, contextWindow);
    assert.equal(map.get("apertus-15").contextWindow, APERTUS_CONTEXT_WINDOW);
    assert.equal(APERTUS_CONTEXT_WINDOW, 131072);
  }
  assert.equal(DEFAULT_LUMO_CONTEXT_WINDOW, 524288);
  assert.equal(byId(MIN_CONTEXT_WINDOW).get("apertus-15").contextWindow, 131072);
  assert.equal(byId(MAX_CONTEXT_WINDOW).get("apertus-15").contextWindow, 131072);
});

test("buildProviderConfig accepts the sane boundary values", () => {
  assert.equal(byId(MIN_CONTEXT_WINDOW).get("lumo-lite").contextWindow, 1024);
  assert.equal(byId(MAX_CONTEXT_WINDOW).get("lumo-lite").contextWindow, 10_000_000);
});

test("buildProviderConfig rejects out-of-range and non-integer context windows", () => {
  for (const bad of [0, -1, 1, MIN_CONTEXT_WINDOW - 1, MAX_CONTEXT_WINDOW + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "262144"]) {
    assert.throws(() => buildProviderConfig(bad as any), `expected ${String(bad)} to be rejected`);
  }
});

test("every model has chat type, max output, and text/image input", () => {
  for (const model of modelsOf()) {
    assert.equal(model.type, "chat");
    assert.equal(model.maxTokens, MAX_OUTPUT_TOKENS);
    assert.equal(model.maxTokens, 32768);
    assert.deepEqual(model.input, ["text", "image"]);
  }
});

test("every model carries the verified compat flags", () => {
  const expected = {
    maxTokensField: "max_tokens",
    supportsStore: false,
    supportsLongCacheRetention: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: true,
  };
  for (const model of modelsOf()) {
    assert.deepEqual(model.compat, expected);
  }
});

test("lumo-lite and lumo-max expose reasoning with the documented thinking level map", () => {
  const expectedMap = {
    off: "none",
    minimal: null,
    low: null,
    medium: "medium",
    high: "high",
    max: "max",
  };
  for (const id of ["lumo-lite", "lumo-max"]) {
    const model = byId().get(id);
    assert.equal(model.reasoning, true);
    assert.deepEqual(model.thinkingLevelMap, expectedMap);
  }
});

test("apertus-15 has reasoning disabled and no thinking level map", () => {
  const apertus = byId().get("apertus-15");
  assert.equal(apertus.reasoning, false);
  assert.equal(apertus.thinkingLevelMap, undefined);
});

test("costs are the euro credit rates and apertus is zero", () => {
  const map = byId();
  assert.deepEqual(map.get("lumo-lite").cost, { input: 0.25, output: 1, cacheRead: 0.03, cacheWrite: 0 });
  assert.deepEqual(map.get("lumo-max").cost, { input: 1.5, output: 5, cacheRead: 0.3, cacheWrite: 0 });
  assert.deepEqual(map.get("apertus-15").cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});
