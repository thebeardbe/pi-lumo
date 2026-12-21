/**
 * Pure logic for the pi-lumo provider: the model catalog, context-window
 * resolution and persistence, the `/lumo-plan` argument parser, and the
 * account probe that reads the enforced context limit out of a rejection.
 *
 * No runtime imports from pi packages live here so the module can be unit
 * tested with plain `node --test`; only types are imported and erased.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/** A chat model entry, the only kind this provider registers. */
type ChatModelConfig = Extract<ProviderModelConfig, { type?: "chat" }>;

export const LUMO_BASE_URL = "https://lumo-api.proton.me/v1";

/** File name of the per-machine state inside the pi agent directory. */
export const STATE_FILE_NAME = "lumo.json";

/** Environment override for the Lumo tiers' context window. */
export const ENV_CONTEXT_WINDOW = "LUMO_CONTEXT_WINDOW";

/**
 * `apertus-15` advertises and enforces 131072: a 131073-token prompt is
 * rejected with "This model's maximum context length is 131072 tokens".
 */
export const APERTUS_CONTEXT_WINDOW = 131072;

/**
 * Default context window for `lumo-lite` and `lumo-max`. Proton's API
 * advertises 262144 to an authenticated caller (and 131072 unauthenticated),
 * but the server accepts up to 524288 and rejects larger prompts with an
 * explicit maximum-context error. Measured 2026-12-21 on a Visionary account.
 * Lower plans may enforce less; `/lumo-plan` and the automatic learning below
 * adapt to that.
 */
export const DEFAULT_LUMO_CONTEXT_WINDOW = 524288;

/** Smallest and largest context window the extension accepts as a setting. */
export const MIN_CONTEXT_WINDOW = 1024;
export const MAX_CONTEXT_WINDOW = 10_000_000;

export const MAX_OUTPUT_TOKENS = 32768;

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

/** The plan choices offered by `/lumo-plan`. */
export const PLAN_CHOICES = [
  { value: 524288, key: "512k", label: "512k tokens (Visionary, Lumo Ultra, Lumo Business)" },
  { value: 262144, key: "256k", label: "256k tokens (other paid plans)" },
  { value: 131072, key: "128k", label: "128k tokens (conservative)" },
] as const;

/** Probe settings: the model, padded payload size and timeout. */
export const PROBE_MODEL = "lumo-lite";
/**
 * The probe deliberately overshoots every known limit so the request is
 * rejected with the real ceiling instead of being generated and billed. One
 * " a" is about one token; 5M is above any published tier (the top tier is
 * 512k) with a wide margin.
 */
export const PROBE_TOKENS = 5_000_000;
export const PROBE_MAX_TOKENS = 4;
export const PROBE_TIMEOUT_MS = 90_000;

/** Per-machine state persisted in `~/.pi/agent/lumo.json`. */
export interface LumoState {
  /** Explicit choice made through `/lumo-plan`. Wins over everything else. */
  selected?: number;
  /** Value learned from a probe or from an API overflow error. */
  detected?: number;
  updatedAt?: string;
}

export type ContextWindowSource = "selected" | "env" | "detected" | "default";

export interface ResolvedContextWindow {
  contextWindow: number;
  source: ContextWindowSource;
}

/** True when a value is a plausible context window in tokens. */
export function isContextWindow(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_CONTEXT_WINDOW &&
    value <= MAX_CONTEXT_WINDOW
  );
}

/**
 * Read the limit out of an API error message. Lumo answers an oversized prompt
 * with: "This model's maximum context length is 524288 tokens. However, ...".
 * Returns undefined for anything that does not match.
 */
export function parseContextLimit(text: string | undefined | null): number | undefined {
  if (!text) return undefined;
  const match = /maximum context length is ([\d,]+) tokens/i.exec(text);
  if (!match) return undefined;
  const value = Number(match[1].replace(/,/g, ""));
  return isContextWindow(value) ? value : undefined;
}

/** Parse an environment override; invalid values are reported and ignored. */
export function parseContextWindowValue(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw.trim());
  if (!isContextWindow(value)) {
    console.error(`[pi-lumo] ignoring ${ENV_CONTEXT_WINDOW}=${JSON.stringify(raw)}: expected an integer token count`);
    return undefined;
  }
  return value;
}

/**
 * Precedence: an explicit `/lumo-plan` choice, then the environment override,
 * then the learned value, then the default.
 */
export function resolveContextWindow(state: LumoState, envRaw: string | undefined): ResolvedContextWindow {
  if (isContextWindow(state.selected)) {
    return { contextWindow: state.selected, source: "selected" };
  }
  const env = parseContextWindowValue(envRaw);
  if (env !== undefined) {
    return { contextWindow: env, source: "env" };
  }
  if (isContextWindow(state.detected)) {
    return { contextWindow: state.detected, source: "detected" };
  }
  return { contextWindow: DEFAULT_LUMO_CONTEXT_WINDOW, source: "default" };
}

/**
 * Read the state file. A missing file is the normal first-run case; a corrupt
 * one is reported and treated as empty.
 */
export function readState(path: string): LumoState {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.error(`[pi-lumo] could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.error(`[pi-lumo] ignoring corrupt ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
  if (!parsed || typeof parsed !== "object") {
    console.error(`[pi-lumo] ignoring ${path}: expected a JSON object`);
    return {};
  }
  const record = parsed as Record<string, unknown>;
  const state: LumoState = {};
  if (isContextWindow(record.selected)) state.selected = record.selected;
  if (isContextWindow(record.detected)) state.detected = record.detected;
  if (typeof record.updatedAt === "string") state.updatedAt = record.updatedAt;
  return state;
}

/** Write the state file; returns false (after logging) when the write fails. */
export function writeState(path: string, state: LumoState): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    return true;
  } catch (error) {
    console.error(`[pi-lumo] could not write ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** What changing the state should tell the user. */
export interface StateUpdate {
  state: LumoState;
  changed: boolean;
  /** "selected" when an explicit pick replaced the state, "detected" for a learned value. */
  kind: "selected" | "detected";
}

/** Record an explicit `/lumo-plan` choice. */
export function selectContextWindow(state: LumoState, value: number, now = new Date()): StateUpdate {
  if (!isContextWindow(value)) {
    throw new Error(`context window out of range: ${value}`);
  }
  if (state.selected === value) {
    return { state, changed: false, kind: "selected" };
  }
  return { state: { ...state, selected: value, updatedAt: now.toISOString() }, changed: true, kind: "selected" };
}

/** Clear the explicit choice and the learned value so detection starts over. */
export function clearContextWindow(state: LumoState, now = new Date()): StateUpdate {
  if (state.selected === undefined && state.detected === undefined) {
    return { state, changed: false, kind: "selected" };
  }
  return { state: { updatedAt: now.toISOString() }, changed: true, kind: "selected" };
}

/**
 * Record a limit the API reported (probe or overflow error). An explicit
 * choice that disagrees is dropped because the API has just contradicted it.
 */
export function learnContextWindow(state: LumoState, value: number, now = new Date()): StateUpdate {
  if (!isContextWindow(value)) {
    throw new Error(`context window out of range: ${value}`);
  }
  const conflictsWithSelection = state.selected !== undefined && state.selected !== value;
  if (!conflictsWithSelection && (state.detected === value || state.selected === value)) {
    return { state, changed: false, kind: "detected" };
  }
  const next: LumoState = { ...state, detected: value, updatedAt: now.toISOString() };
  if (conflictsWithSelection) next.selected = undefined;
  return { state: next, changed: true, kind: "detected" };
}

/** Parsed `/lumo-plan` argument. */
export type PlanCommand =
  | { action: "menu" }
  | { action: "status" }
  | { action: "auto" }
  | { action: "detect" }
  | { action: "set"; value: number };

/** Parse `/lumo-plan [auto|detect|status|512k|256k|128k|<tokens>]`. */
export function parsePlanCommand(args: string): PlanCommand {
  const text = args.trim().toLowerCase();
  if (text === "") return { action: "menu" };
  if (text === "status") return { action: "status" };
  if (text === "auto") return { action: "auto" };
  if (text === "detect") return { action: "detect" };
  for (const choice of PLAN_CHOICES) {
    if (text === choice.key) return { action: "set", value: choice.value };
  }
  const numeric = Number(text);
  if (isContextWindow(numeric)) return { action: "set", value: numeric };
  throw new Error(`unknown /lumo-plan argument: ${args.trim()}`);
}

/** Result of one context-limit probe. */
export type ProbeResult =
  | { kind: "limit"; contextWindow: number }
  | { kind: "accepted"; detail: string }
  | { kind: "failed"; detail: string };

export interface ProbeOptions {
  fetchImpl?: typeof fetch;
  tokens?: number;
  timeoutMs?: number;
}

/**
 * Send one deliberately oversized prompt to Lumo. An over-limit request is
 * rejected before generation and its 400 names the enforced context window;
 * that rejection is not billed. An accepted response means the account is
 * allowed more than the probe size: report it instead of guessing, and never
 * throw.
 */
export async function probeContextLimit(apiKey: string, options: ProbeOptions = {}): Promise<ProbeResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const tokens = options.tokens ?? PROBE_TOKENS;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const body = {
    model: PROBE_MODEL,
    messages: [{ role: "user", content: `Reply with OK.\n${" a".repeat(tokens)}` }],
    max_tokens: PROBE_MAX_TOKENS,
    reasoning_effort: "none",
  };
  try {
    const response = await fetchImpl(`${LUMO_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (response.ok) {
      return {
        kind: "accepted",
        detail: `a ${tokens}-token prompt was accepted, so this account allows more than that; keeping the current setting`,
      };
    }
    const limit = parseContextLimit(text);
    if (limit !== undefined) {
      return { kind: "limit", contextWindow: limit };
    }
    return { kind: "failed", detail: `HTTP ${response.status}: ${text.slice(0, 200)}` };
  } catch (error) {
    return { kind: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Build the provider registration for a resolved Lumo-tier context window. */
export function buildProviderConfig(lumoContextWindow: number): ProviderConfig {
  if (!isContextWindow(lumoContextWindow)) {
    throw new Error(`context window out of range: ${lumoContextWindow}`);
  }
  const chatModels: ChatModelConfig[] = [
    {
      type: "chat",
      id: "lumo-lite",
      name: "Lumo Lite",
      reasoning: true,
      thinkingLevelMap: THINKING_LEVEL_MAP,
      compat: COMPAT,
      input: ["text", "image"],
      cost: LUMO_LITE_COST,
      contextWindow: lumoContextWindow,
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
      contextWindow: lumoContextWindow,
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
  return {
    name: "Proton Lumo",
    baseUrl: LUMO_BASE_URL,
    apiKey: "$LUMO_API_KEY",
    api: "openai-completions",
    models: chatModels,
  };
}
