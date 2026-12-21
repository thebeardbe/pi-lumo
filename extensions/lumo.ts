/**
 * Proton Lumo provider for pi.
 *
 * Registers the official Lumo API as the `lumo` provider. The API speaks
 * OpenAI Chat Completions, so request conversion, streaming, tool calls,
 * cancellation and usage accounting all come from pi's built-in
 * implementation; this extension only supplies the endpoint, the catalog and
 * the verified differences from a stock OpenAI endpoint.
 *
 * Authentication: run `/login` and pick "Proton Lumo", or export LUMO_API_KEY.
 * Create keys in the Lumo app on the API page.
 */

import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/** A chat model entry, the only kind this provider registers. */
type ChatModelConfig = Extract<ProviderModelConfig, { type?: "chat" }>;

const LUMO_BASE_URL = "https://lumo-api.proton.me/v1";

/**
 * Context windows, three different numbers depending on who you ask:
 * `GET /v1/models` says 131072 for every model to an unauthenticated caller
 * and 262144 for the two Lumo tiers to a keyed caller, but the server
 * enforces 524288 on those tiers. Measured on 2026-12-20: lumo-lite accepted
 * prompts of 150067, 260067, 270067 and 520067 tokens, then a 600000-token
 * prompt was rejected with "This model's maximum context length is 524288
 * tokens"; lumo-max rejected a 530000-token prompt with the same text. That
 * error matches pi's overflow detection, so a smaller cap on another account
 * still compacts and retries instead of failing hard.
 * apertus-15 advertises and enforces 131072: a 131073-token prompt is
 * rejected with "This model's maximum context length is 131072 tokens".
 */
const LUMO_CONTEXT_WINDOW = 524288;
const APERTUS_CONTEXT_WINDOW = 131072;

/**
 * Lumo publishes no per-model output ceiling. The API accepted 32768 for all
 * three models (and up to 524288 for lumo-lite), so 32768 is a safe request
 * size; pi clamps it to whatever room the context has left.
 */
const MAX_OUTPUT_TOKENS = 32768;

/**
 * Lumo accepts reasoning_effort `none`, `medium`, `high` and `max`. There is no
 * equivalent for `minimal` or `low`, so those levels are hidden in /thinking.
 */
const THINKING_LEVEL_MAP: ChatModelConfig["thinkingLevelMap"] = {
  off: "none",
  minimal: null,
  low: null,
  medium: "medium",
  high: "high",
  max: "max",
};

/**
 * Verified differences from a stock OpenAI endpoint: Lumo takes `max_tokens`
 * rather than `max_completion_tokens`, has no `store` field, no 24h prompt
 * cache retention and no developer role. `reasoning_effort` is supported.
 * pi would otherwise auto-detect `max_completion_tokens` and `store` from the
 * unfamiliar base URL.
 */
const COMPAT: ChatModelConfig["compat"] = {
  maxTokensField: "max_tokens",
  supportsStore: false,
  supportsLongCacheRetention: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
};

/**
 * Lumo bills in credits at 1 credit = 1 EUR. pi's cost fields are USD per
 * million tokens and there is no currency setting, so the euro rates are
 * stored unchanged: the footer prints a "$" glyph but the digits are euros.
 */
const LUMO_LITE_COST = { input: 0.25, output: 1, cacheRead: 0.03, cacheWrite: 0 };
const LUMO_MAX_COST = { input: 1.5, output: 5, cacheRead: 0.3, cacheWrite: 0 };
/** apertus-15 has no published price yet, so its rates stay at zero. */
const UNPRICED_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const CHAT_MODELS: ChatModelConfig[] = [
  {
    type: "chat",
    id: "lumo-lite",
    name: "Lumo Lite",
    reasoning: true,
    thinkingLevelMap: THINKING_LEVEL_MAP,
    compat: COMPAT,
    input: ["text", "image"],
    cost: LUMO_LITE_COST,
    contextWindow: LUMO_CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT_TOKENS,
  },
  {
    type: "chat",
    id: "lumo-max",
    name: "Lumo Max",
    reasoning: true,
    thinkingLevelMap: THINKING_LEVEL_MAP,
    compat: COMPAT,
    input: ["text", "image"],
    cost: LUMO_MAX_COST,
    contextWindow: LUMO_CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT_TOKENS,
  },
  {
    type: "chat",
    id: "apertus-15",
    name: "Apertus 1.5",
    // The API accepts reasoning_effort for apertus-15 but returns no reasoning
    // field and zero reasoning tokens at any level, so no thinking levels are
    // offered.
    reasoning: false,
    compat: COMPAT,
    input: ["text", "image"],
    cost: UNPRICED_COST,
    contextWindow: APERTUS_CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT_TOKENS,
  },
];

export const LUMO_PROVIDER_CONFIG: ProviderConfig = {
  name: "Proton Lumo",
  baseUrl: LUMO_BASE_URL,
  apiKey: "$LUMO_API_KEY",
  api: "openai-completions",
  models: CHAT_MODELS,
};

export default function (pi: ExtensionAPI) {
  pi.registerProvider("lumo", LUMO_PROVIDER_CONFIG);
}
