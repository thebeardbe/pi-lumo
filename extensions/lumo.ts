/**
 * Proton Lumo provider for pi.
 *
 * Registers the official Lumo API as the `lumo` provider. The API speaks
 * OpenAI Chat Completions, so request conversion, streaming, tool calls,
 * cancellation and usage accounting all come from pi's built-in
 * implementation; this extension supplies the endpoint, the catalog, the
 * verified compatibility flags, and the per-account context window.
 *
 * Context window: Proton advertises one number and enforces another, and the
 * enforced one depends on the plan. The extension starts from the highest
 * known tier (524288 tokens on `lumo-lite` and `lumo-max`) and learns the real
 * value two ways: an optional probe on first start (an over-limit request is
 * rejected free and names the limit), or the API's own overflow error when a
 * request exceeds it. `/lumo-plan` sets it by hand.
 *
 * Authentication: run `/login` and pick "Proton Lumo", or export LUMO_API_KEY.
 */

import { join } from "node:path";

import {
  getAgentDir,
  readStoredCredential,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
  APERTUS_CONTEXT_WINDOW,
  buildProviderConfig,
  clearContextWindow,
  ENV_CONTEXT_WINDOW,
  learnContextWindow,
  parseContextLimit,
  parsePlanCommand,
  PLAN_CHOICES,
  probeContextLimit,
  readState,
  resolveContextWindow,
  selectContextWindow,
  STATE_FILE_NAME,
  writeState,
  type LumoState,
  type StateUpdate,
} from "../src/lumo-core.ts";

const PROVIDER_ID = "lumo";
const MENU_AUTO = "Auto: detect my account's limit";
const MENU_DETECT = "Detect now (sends one oversized probe, rejected free)";

function log(message: string): void {
  console.error(`[pi-lumo] ${message}`);
}

/** The API key used for probing: env first, then the stored `/login` credential. */
function resolveProbeApiKey(): string | undefined {
  const fromEnv = process.env.LUMO_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const credential = readStoredCredential(PROVIDER_ID);
  if (credential?.type === "api_key" && credential.key) return credential.key;
  if (credential) log(`stored ${PROVIDER_ID} credential is not an API key (${credential.type}); cannot probe`);
  return undefined;
}

export default function (pi: ExtensionAPI) {
  const statePath = join(getAgentDir(), STATE_FILE_NAME);
  let state: LumoState = readState(statePath);
  let effective = resolveContextWindow(state, process.env[ENV_CONTEXT_WINDOW]);
  let detectionRunning = false;

  const applyProvider = (): void => {
    try {
      pi.registerProvider(PROVIDER_ID, buildProviderConfig(effective.contextWindow));
    } catch (error) {
      // The background probe can outlive a short session; the persisted state
      // is applied on the next start.
      log(
        `could not re-register the provider now (applies next session): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const notify = (ctx: ExtensionContext | undefined, message: string, kind: "info" | "error" = "info"): void => {
    try {
      if (ctx?.hasUI) {
        ctx.ui.notify(message, kind);
        return;
      }
    } catch (error) {
      // The session can end while a background probe is still running; the
      // log line below is then the only way to report the result.
      log(`could not reach the session (${error instanceof Error ? error.message : String(error)})`);
    }
    log(message);
  };

  const persistAndApply = (update: StateUpdate, ctx?: ExtensionContext): void => {
    state = update.state;
    writeState(statePath, state);
    effective = resolveContextWindow(state, process.env[ENV_CONTEXT_WINDOW]);
    applyProvider();
    log(`context window for lumo-lite and lumo-max: ${effective.contextWindow} (${effective.source})`);
    if (effective.source === "env" && update.kind === "detected" && effective.contextWindow !== state.detected) {
      notify(
        ctx,
        `${ENV_CONTEXT_WINDOW}=${effective.contextWindow} overrides the ${state.detected} that Lumo reported; adjust or unset it`,
        "error",
      );
    }
  };

  applyProvider();

  const runDetection = async (ctx?: ExtensionContext): Promise<void> => {
    if (detectionRunning) return;
    detectionRunning = true;
    try {
      const apiKey = resolveProbeApiKey();
      if (!apiKey) {
        log("no Lumo API key available; skipping context window probe until after /login");
        return;
      }
      const result = await probeContextLimit(apiKey);
      if (result.kind === "limit") {
        const update = learnContextWindow(state, result.contextWindow);
        if (!update.changed) {
          notify(ctx, `Lumo context window: ${result.contextWindow} tokens (already known)`);
          return;
        }
        persistAndApply(update, ctx);
        notify(ctx, `Lumo context window detected: ${result.contextWindow} tokens`);
        return;
      }
      if (result.kind === "accepted") {
        log(`probe: ${result.detail}`);
        notify(ctx, `Lumo probe: ${result.detail}`);
        return;
      }
      log(`probe failed: ${result.detail}`);
      notify(ctx, `Lumo context probe failed: ${result.detail}`, "error");
    } catch (error) {
      log(`detection failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    } finally {
      detectionRunning = false;
    }
  };

  const statusLine = (): string =>
    `Lumo context window: ${effective.contextWindow} tokens (${effective.source}); ` +
    `apertus-15: ${APERTUS_CONTEXT_WINDOW} tokens (enforced); state: ${statePath}`;

  pi.on("session_start", async (_event, ctx) => {
    const needsDetection =
      state.selected === undefined &&
      state.detected === undefined &&
      resolveContextWindow(state, process.env[ENV_CONTEXT_WINDOW]).source === "default";
    if (!needsDetection) return;
    // Background probe: never blocks startup and never throws into pi.
    void runDetection(ctx).catch((error) => {
      log(`background detection failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  });

  pi.on("message_end", async (event, ctx) => {
    const message = event.message as
      | { role?: string; provider?: string; stopReason?: string; errorMessage?: string }
      | undefined;
    if (message?.role !== "assistant") return;
    if (message.provider !== PROVIDER_ID) return;
    if (message.stopReason !== "error" || !message.errorMessage) return;
    const limit = parseContextLimit(message.errorMessage);
    if (limit === undefined) return;
    const update = learnContextWindow(state, limit);
    if (!update.changed) return;
    log(`API error reported a ${limit}-token context window`);
    persistAndApply(update, ctx);
    notify(ctx, `Lumo context window: ${limit} tokens (learned from the API error)`);
  });

  pi.registerCommand("lumo-plan", {
    description: "Show or set the Lumo context window for your Proton plan",
    handler: async (args, ctx) => {
      let command;
      try {
        command = parsePlanCommand(args);
      } catch (error) {
        notify(ctx, error instanceof Error ? error.message : String(error), "error");
        return;
      }
      switch (command.action) {
        case "status":
          notify(ctx, statusLine());
          return;
        case "set": {
          const update = selectContextWindow(state, command.value);
          if (update.changed) {
            persistAndApply(update, ctx);
          } else {
            applyProvider();
          }
          notify(ctx, `Lumo context window set to ${effective.contextWindow} tokens`);
          return;
        }
        case "auto": {
          const update = clearContextWindow(state);
          if (update.changed) persistAndApply(update, ctx);
          notify(ctx, "Lumo context window: auto, probing your account");
          await runDetection(ctx);
          return;
        }
        case "detect":
          notify(ctx, "Probing Lumo for your account's context window");
          await runDetection(ctx);
          return;
        case "menu": {
          if (!ctx.hasUI) {
            notify(ctx, `${statusLine()} (run /lumo-plan 512k|256k|128k|auto|detect to change)`);
            return;
          }
          const labels = [MENU_AUTO, ...PLAN_CHOICES.map((choice) => choice.label), MENU_DETECT];
          const picked = await ctx.ui.select(`Lumo context window (currently ${effective.contextWindow}, ${effective.source}):`, labels);
          if (picked === undefined || picked === null) return;
          if (picked === MENU_AUTO) {
            const update = clearContextWindow(state);
            if (update.changed) persistAndApply(update, ctx);
            notify(ctx, "Lumo context window: auto, probing your account");
            await runDetection(ctx);
            return;
          }
          if (picked === MENU_DETECT) {
            await runDetection(ctx);
            return;
          }
          const choice = PLAN_CHOICES.find((entry) => entry.label === picked);
          if (!choice) {
            log(`unexpected /lumo-plan selection: ${picked}`);
            return;
          }
          const update = selectContextWindow(state, choice.value);
          if (update.changed) persistAndApply(update, ctx);
          notify(ctx, `Lumo context window set to ${effective.contextWindow} tokens`);
          return;
        }
      }
    },
  });
}
