import assert from "node:assert/strict";
import { test } from "node:test";

import type { ProviderConfig } from "@earendil-works/pi-coding-agent";

import register, { LUMO_PROVIDER_CONFIG } from "../extensions/lumo.ts";

interface RegisteredProvider {
  id: string;
  config: ProviderConfig;
}

function registerInto(): RegisteredProvider {
  let registered: RegisteredProvider | undefined;
  const pi = {
    registerProvider(id: string, config: ProviderConfig) {
      registered = { id, config };
    },
  };
  register(pi as Parameters<typeof register>[0]);
  assert.ok(registered, "extension did not call registerProvider");
  return registered;
}

test("registers the official Lumo API under the lumo provider id", () => {
  const { id, config } = registerInto();
  assert.equal(id, "lumo");
  assert.equal(config.baseUrl, "https://lumo-api.proton.me/v1");
  assert.equal(config.api, "openai-completions");
  assert.equal(config.apiKey, "$LUMO_API_KEY");
});

test("exposes the three chat models the API lists", () => {
  const ids = (LUMO_PROVIDER_CONFIG.models ?? []).map((model) => model.id);
  assert.deepEqual(ids, ["lumo-lite", "lumo-max", "apertus-15"]);
});

test("every model declares the shared shape and verified compat flags", () => {
  for (const model of LUMO_PROVIDER_CONFIG.models ?? []) {
    assert.equal(model.type, "chat");
    assert.equal(model.type === "chat" && model.maxTokens, 32768);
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

test("context windows follow the enforced limits, not the advertised ones", () => {
  const byId = new Map((LUMO_PROVIDER_CONFIG.models ?? []).map((model) => [model.id, model]));
  assert.equal(byId.get("lumo-lite")?.contextWindow, 524288);
  assert.equal(byId.get("lumo-max")?.contextWindow, 524288);
  assert.equal(byId.get("apertus-15")?.contextWindow, 131072);
});

test("lumo tiers expose the reasoning levels, apertus-15 offers none", () => {
  const byId = new Map((LUMO_PROVIDER_CONFIG.models ?? []).map((model) => [model.id, model]));
  const lumo = byId.get("lumo-lite");
  assert.equal(lumo?.type === "chat" && lumo.reasoning, true);
  assert.deepEqual(lumo?.type === "chat" && lumo.thinkingLevelMap, {
    off: "none",
    minimal: null,
    low: null,
    medium: "medium",
    high: "high",
    max: "max",
  });
  const max = byId.get("lumo-max");
  assert.equal(max?.type === "chat" && max.reasoning, true);
  const apertus = byId.get("apertus-15");
  assert.equal(apertus?.type === "chat" && apertus.reasoning, false);
});

test("paid models carry the euro credit rates, apertus-15 stays at zero", () => {
  const byId = new Map((LUMO_PROVIDER_CONFIG.models ?? []).map((model) => [model.id, model]));
  assert.deepEqual(byId.get("lumo-lite")?.cost, {
    input: 0.25,
    output: 1,
    cacheRead: 0.03,
    cacheWrite: 0,
  });
  assert.deepEqual(byId.get("lumo-max")?.cost, {
    input: 1.5,
    output: 5,
    cacheRead: 0.3,
    cacheWrite: 0,
  });
  assert.deepEqual(byId.get("apertus-15")?.cost, {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
});
