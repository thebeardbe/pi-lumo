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
  applyProbeLimit,
  buildProviderConfig,
  clearContextWindow,
  ENV_CONTEXT_WINDOW,
  isLumoTierModel,
  learnContextWindow,
  parseContextLimit,
  parsePlanCommand,
  PLAN_CHOICES,
  probeContextLimit,
  readState,
  recordProbeOutcome,
  resolveContextWindow,
  selectContextWindow,
  shouldAutoProbe,
  STATE_FILE_NAME,
  writeState,
  type LumoState,
  type StateUpdate,
} from "../src/lumo-core.ts";

const PROVIDER_ID = "lumo";
const MENU_AUTO = "Auto: detect my account's limit";
const MENU_DETECT = "Detect now (sends one oversized probe, rejected free)";

type ProbeMode = "background" | "explicit";

type DetectionOutcome =
  | {
      kind: "limit";
      contextWindow: number;
      keptSelection: boolean;
      alreadyKnown: boolean;
      selected?: number;
    }
  | { kind: "accepted"; detail: string }
  | { kind: "failed"; detail: string }
  | { kind: "skipped"; detail: string };

interface ProbeReporter {
  ctx: ExtensionContext | undefined;
  mode: ProbeMode;
}

interface ActiveProbe {
  explicit: boolean;
  startedAt: Date;
  promise: Promise<DetectionOutcome>;
  reporter: ProbeReporter;
  /** Explicit callers waiting on a probe another explicit caller already owns. */
  waiters: ProbeReporter[];
}

function log(message: string): void {
  console.error(`[pi-lumo] ${message}`);
}

interface ProbeApiKeyResolution {
  key?: string;
  /** Why probing is skipped when no literal key is available. */
  skipDetail?: string;
}

/**
 * The API key used for probing: the stored `/login` API key read literally
 * first, then `LUMO_API_KEY` only when no stored credential exists at all. Any
 * stored credential owns the provider, matching pi's request auth: a
 * non-API-key credential (for example `oauth`), or an API key that is empty,
 * whitespace-only or malformed, skips the probe instead of falling back to the
 * environment. pi resolves templates such as `$VAR` or `!command` for real
 * requests, but its resolver is not public, so a stored key that looks like a
 * template is treated as unresolvable and the probe is skipped instead of
 * sending the literal template as the Bearer token.
 */
function resolveProbeApiKey(): ProbeApiKeyResolution {
  const credential = readStoredCredential(PROVIDER_ID);
  if (credential) {
    if (credential.type !== "api_key") {
      log(`stored ${PROVIDER_ID} credential is not an API key (${credential.type}); cannot probe`);
      return {
        skipDetail: `the stored /login credential is not an API key (type: ${credential.type}); skipping the probe (run /login or use /lumo-plan to set the context window by hand)`,
      };
    }
    if (typeof credential.key !== "string") {
      log(`stored ${PROVIDER_ID} credential has a malformed API key (${credential.type}); cannot probe`);
      return {
        skipDetail: "the stored /login API key is malformed, not a string; run /login again",
      };
    }
    const trimmed = credential.key.trim();
    if (!trimmed) {
      return {
        skipDetail:
          "the stored /login API key is empty; skipping the probe (run /login or use /lumo-plan to set the context window by hand)",
      };
    }
    if (trimmed.startsWith("!") || trimmed.includes("$")) {
      return {
        skipDetail:
          "the stored /login credential looks like a template ($VAR or !command) that pi resolves for requests but the probe cannot resolve; skipping the probe (use /lumo-plan to set the context window by hand)",
      };
    }
    return { key: credential.key };
  }
  const fromEnv = process.env.LUMO_API_KEY?.trim();
  if (fromEnv) return { key: fromEnv };
  return {};
}

export default function (pi: ExtensionAPI) {
  const statePath = join(getAgentDir(), STATE_FILE_NAME);
  let state: LumoState = readState(statePath);
  let effective = resolveContextWindow(state, process.env[ENV_CONTEXT_WINDOW]);
  let activeProbe: ActiveProbe | undefined;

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

  const notify = (
    ctx: ExtensionContext | undefined,
    message: string,
    kind: "info" | "error" = "info",
    options: { alreadyLogged?: boolean } = {},
  ): void => {
    let notified = false;
    try {
      if (ctx?.hasUI) {
        ctx.ui.notify(message, kind);
        notified = true;
      }
    } catch (error) {
      // The session can end while a background probe is still running; the
      // log line below is then the only way to report the result.
      log(`could not reach the session (${error instanceof Error ? error.message : String(error)})`);
    }
    if (!notified && !options.alreadyLogged) log(message);
  };

  const persistAndApply = (
    update: StateUpdate,
    ctx?: ExtensionContext,
    options: { logChange?: boolean } = {},
  ): void => {
    state = update.state;
    writeState(statePath, state);
    effective = resolveContextWindow(state, process.env[ENV_CONTEXT_WINDOW]);
    applyProvider();
    if (options.logChange !== false) {
      log(`context window for lumo-lite and lumo-max: ${effective.contextWindow} (${effective.source})`);
    }
    if (effective.source === "env" && update.kind === "detected" && effective.contextWindow !== state.detected) {
      notify(
        ctx,
        `${ENV_CONTEXT_WINDOW}=${effective.contextWindow} overrides the ${state.detected} that Lumo reported; adjust or unset it`,
        "error",
      );
    }
  };

  applyProvider();

  const executeProbe = async (probe: ActiveProbe): Promise<DetectionOutcome> => {
    const resolution = resolveProbeApiKey();
    if (!resolution.key) {
      return {
        kind: "skipped",
        detail:
          resolution.skipDetail ??
          "no Lumo API key available; run /login or set LUMO_API_KEY, then /lumo-plan detect",
      };
    }
    const result = await probeContextLimit(resolution.key);
    const ctx = probe.reporter.ctx;
    if (result.kind === "limit") {
      const applied = applyProbeLimit(state, result.contextWindow, {
        background: !probe.explicit,
        startedAt: probe.startedAt,
      });
      // With no UI the probe result below is the single stderr line; avoid a
      // second state-change line for the same outcome.
      persistAndApply(applied.update, ctx, { logChange: ctx?.hasUI === true });
      return {
        kind: "limit",
        contextWindow: result.contextWindow,
        keptSelection: applied.keptSelection,
        alreadyKnown: applied.alreadyKnown,
        selected: state.selected,
      };
    }
    if (result.kind === "accepted") {
      persistAndApply(recordProbeOutcome(state, "accepted"), ctx, { logChange: ctx?.hasUI === true });
      return { kind: "accepted", detail: result.detail };
    }
    persistAndApply(recordProbeOutcome(state, "failed"), ctx, { logChange: ctx?.hasUI === true });
    return { kind: "failed", detail: result.detail };
  };

  const startProbe = (explicit: boolean, reporter: ProbeReporter): ActiveProbe => {
    const probe: ActiveProbe = {
      explicit,
      startedAt: new Date(),
      reporter,
      waiters: [],
      promise: Promise.resolve({ kind: "skipped", detail: "" }),
    };
    probe.promise = executeProbe(probe)
      .catch((error): DetectionOutcome => {
        log(`detection failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        return { kind: "failed", detail: error instanceof Error ? error.message : String(error) };
      })
      .finally(() => {
        if (activeProbe === probe) activeProbe = undefined;
      });
    activeProbe = probe;
    return probe;
  };

  const reportDetection = (ctx: ExtensionContext | undefined, outcome: DetectionOutcome, mode: ProbeMode): void => {
    switch (outcome.kind) {
      case "limit":
        if (outcome.keptSelection) {
          const message = `Lumo probe reported ${outcome.contextWindow} tokens; keeping your explicit /lumo-plan choice of ${outcome.selected} tokens`;
          log(message);
          notify(ctx, message, "info", { alreadyLogged: true });
          return;
        }
        if (outcome.alreadyKnown) {
          notify(ctx, `Lumo context window: ${outcome.contextWindow} tokens (already known)`);
          return;
        }
        notify(ctx, `Lumo context window detected: ${outcome.contextWindow} tokens`);
        return;
      case "accepted":
        log(`probe: ${outcome.detail}`);
        notify(ctx, `Lumo probe: ${outcome.detail}`, "info", { alreadyLogged: true });
        return;
      case "failed":
        log(`probe failed: ${outcome.detail}`);
        notify(ctx, `Lumo context probe failed: ${outcome.detail}`, "error", { alreadyLogged: true });
        return;
      case "skipped":
        log(`probe skipped: ${outcome.detail}`);
        if (mode === "explicit") {
          notify(ctx, `Lumo context probe skipped: ${outcome.detail}`, "error", { alreadyLogged: true });
        }
        return;
    }
  };

  const runDetection = async (ctx: ExtensionContext | undefined, mode: ProbeMode): Promise<void> => {
    const reporter: ProbeReporter = { ctx, mode };
    let probe = activeProbe;
    if (probe) {
      log("context window probe already running; waiting for its result");
      if (mode === "explicit") {
        probe.explicit = true;
        if (probe.reporter.mode !== "explicit") {
          probe.reporter = reporter;
        } else {
          probe.waiters.push(reporter);
        }
      }
    } else {
      probe = startProbe(mode === "explicit", reporter);
    }
    const outcome = await probe.promise;
    const waiterIndex = probe.waiters.indexOf(reporter);
    if (waiterIndex !== -1) probe.waiters.splice(waiterIndex, 1);
    // Background callers keep their silence when an explicit caller owns the
    // probe's report; every explicit caller gets the outcome once.
    if (probe.reporter !== reporter && waiterIndex === -1) return;
    reportDetection(ctx, outcome, mode);
  };

  const statusLine = (): string =>
    `Lumo context window: ${effective.contextWindow} tokens (${effective.source}); ` +
    `apertus-15: ${APERTUS_CONTEXT_WINDOW} tokens (enforced); state: ${statePath}`;

  pi.on("session_start", async (_event, ctx) => {
    if (!shouldAutoProbe(state, process.env[ENV_CONTEXT_WINDOW])) return;
    // Background probe: never blocks startup and never throws into pi.
    void runDetection(ctx, "background").catch((error) => {
      log(`background detection failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  });

  pi.on("message_end", async (event, ctx) => {
    const message = event.message as
      | { role?: string; provider?: string; model?: string; stopReason?: string; errorMessage?: string }
      | undefined;
    if (message?.role !== "assistant") return;
    if (message.provider !== PROVIDER_ID) return;
    if (!isLumoTierModel(message.model)) return;
    if (message.stopReason !== "error" || !message.errorMessage) return;
    const limit = parseContextLimit(message.errorMessage);
    if (limit === undefined) return;
    const update = learnContextWindow(state, limit);
    if (!update.changed) return;
    log(`API error on ${message.model} reported a ${limit}-token context window`);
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
          persistAndApply(selectContextWindow(state, command.value), ctx);
          notify(ctx, `Lumo context window set to ${effective.contextWindow} tokens`);
          return;
        }
        case "auto": {
          const update = clearContextWindow(state);
          if (update.changed) persistAndApply(update, ctx);
          notify(ctx, "Lumo context window: auto, probing your account");
          await runDetection(ctx, "explicit");
          return;
        }
        case "detect":
          notify(ctx, "Probing Lumo for your account's context window");
          await runDetection(ctx, "explicit");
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
            await runDetection(ctx, "explicit");
            return;
          }
          if (picked === MENU_DETECT) {
            await runDetection(ctx, "explicit");
            return;
          }
          const choice = PLAN_CHOICES.find((entry) => entry.label === picked);
          if (!choice) {
            log(`unexpected /lumo-plan selection: ${picked}`);
            return;
          }
          persistAndApply(selectContextWindow(state, choice.value), ctx);
          notify(ctx, `Lumo context window set to ${effective.contextWindow} tokens`);
          return;
        }
      }
    },
  });
}
