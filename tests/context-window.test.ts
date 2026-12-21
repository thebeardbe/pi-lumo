import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applyProbeLimit,
  clearContextWindow,
  DEFAULT_LUMO_CONTEXT_WINDOW,
  ENV_CONTEXT_WINDOW,
  isContextWindow,
  isProbeOutcome,
  learnContextWindow,
  parseContextWindowValue,
  PROBE_FAILED_RETRY_MS,
  recordProbeOutcome,
  resolveContextWindow,
  selectContextWindow,
  shouldAutoProbe,
  type LumoState,
} from "../src/lumo-core.ts";

const NOW = new Date("2026-12-21T12:00:00.000Z");

function captureConsoleErrors<T>(fn: () => T): { result: T; logs: string[] } {
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  try {
    return { result: fn(), logs };
  } finally {
    console.error = original;
  }
}

test("isContextWindow accepts only sane positive integer token counts", () => {
  assert.equal(isContextWindow(1024), true);
  assert.equal(isContextWindow(524288), true);
  assert.equal(isContextWindow(10_000_000), true);
  assert.equal(isContextWindow(1023), false);
  assert.equal(isContextWindow(10_000_001), false);
  assert.equal(isContextWindow(0), false);
  assert.equal(isContextWindow(-5), false);
  assert.equal(isContextWindow(1.5), false);
  assert.equal(isContextWindow(Number.NaN), false);
  assert.equal(isContextWindow(Number.POSITIVE_INFINITY), false);
  assert.equal(isContextWindow("262144"), false);
  assert.equal(isContextWindow(true), false);
});

test("resolveContextWindow precedence: selected > env > detected > default", () => {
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
  assert.deepEqual(resolveContextWindow({ selected: 1024, detected: 262144 }, undefined), {
    contextWindow: 1024,
    source: "selected",
  });
});

test("resolveContextWindow ignores invalid env values, logs, and falls back", () => {
  const { result, logs } = captureConsoleErrors(() => resolveContextWindow({ detected: 262144 }, "nonsense"));
  assert.deepEqual(result, { contextWindow: 262144, source: "detected" });
  assert.ok(logs.some((line) => line.includes(ENV_CONTEXT_WINDOW) && line.includes("nonsense")));
});

test("parseContextWindowValue accepts trim and the sane boundaries", () => {
  assert.equal(parseContextWindowValue(undefined), undefined);
  assert.equal(parseContextWindowValue(""), undefined);
  assert.equal(parseContextWindowValue("   "), undefined);
  assert.equal(parseContextWindowValue("1024"), 1024);
  assert.equal(parseContextWindowValue(" 262144 "), 262144);
  assert.equal(parseContextWindowValue("10000000"), 10_000_000);
});

test("parseContextWindowValue ignores and logs invalid non-empty values", () => {
  for (const raw of ["not-a-number", "-5", "0", "1023", "10000001", "1.5", "Infinity", "NaN"]) {
    const { result, logs } = captureConsoleErrors(() => parseContextWindowValue(raw));
    assert.equal(result, undefined, `expected ${raw} to be ignored`);
    assert.ok(
      logs.some((line) => line.includes(ENV_CONTEXT_WINDOW) && line.includes(JSON.stringify(raw))),
      `expected a log line for ${raw}`,
    );
  }
});

test("selectContextWindow records an explicit choice with an ISO timestamp", () => {
  const update = selectContextWindow({}, 262144, NOW);
  assert.equal(update.changed, true);
  assert.equal(update.kind, "selected");
  assert.equal(update.state.selected, 262144);
  assert.equal(update.state.selectedAt, NOW.toISOString());
  assert.equal(update.state.updatedAt, NOW.toISOString());
});

test("selectContextWindow re-affirming the same value refreshes selectedAt and updatedAt", () => {
  const state: LumoState = {
    selected: 262144,
    selectedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const update = selectContextWindow(state, 262144, NOW);
  assert.equal(update.changed, true, "re-affirming is never a silent no-op");
  assert.equal(update.kind, "selected");
  assert.equal(update.state.selected, 262144);
  assert.equal(update.state.selectedAt, NOW.toISOString());
  assert.equal(update.state.updatedAt, NOW.toISOString());
  assert.notEqual(update.state, state, "a re-affirmed selection returns a new state object");
  assert.deepEqual(
    state,
    {
      selected: 262144,
      selectedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    "input state must not be mutated",
  );
});

test("selectContextWindow preserves unrelated fields when re-affirming and when changing value", () => {
  const state: LumoState = {
    selected: 262144,
    selectedAt: "2026-01-01T00:00:00.000Z",
    detected: 131072,
    updatedAt: "2026-01-01T00:00:00.000Z",
    probedAt: "2026-01-02T00:00:00.000Z",
    probeOutcome: "limit",
  };

  const same = selectContextWindow(state, 262144, NOW);
  assert.equal(same.changed, true);
  assert.equal(same.kind, "selected");
  assert.equal(same.state.selected, 262144);
  assert.equal(same.state.selectedAt, NOW.toISOString());
  assert.equal(same.state.updatedAt, NOW.toISOString());
  assert.equal(same.state.detected, 131072);
  assert.equal(same.state.probedAt, "2026-01-02T00:00:00.000Z");
  assert.equal(same.state.probeOutcome, "limit");

  const different = selectContextWindow(state, 524288, NOW);
  assert.equal(different.changed, true);
  assert.equal(different.kind, "selected");
  assert.equal(different.state.selected, 524288, "selecting a different value still works");
  assert.equal(different.state.selectedAt, NOW.toISOString());
  assert.equal(different.state.updatedAt, NOW.toISOString());
  assert.equal(different.state.detected, 131072);
});

test("selectContextWindow adds selectedAt to a legacy state that had only selected", () => {
  const update = selectContextWindow({ selected: 524288 }, 524288, NOW);
  assert.equal(update.changed, true);
  assert.equal(update.state.selected, 524288);
  assert.equal(update.state.selectedAt, NOW.toISOString());
  assert.equal(update.state.updatedAt, NOW.toISOString());
});

test("re-affirming the same value during a foreground probe keeps the selection and refreshed timestamp", () => {
  const startedAt = new Date(NOW.getTime() - 60_000);
  const prior: LumoState = { selected: 524288, selectedAt: "2026-12-21T11:00:00.000Z" };
  const reaffirmed = selectContextWindow(prior, 524288, NOW);
  const applied = applyProbeLimit(reaffirmed.state, 262144, { startedAt }, NOW);
  assert.equal(applied.keptSelection, true);
  assert.equal(applied.update.state.selected, 524288);
  assert.equal(applied.update.state.selectedAt, NOW.toISOString());
  assert.equal(applied.update.state.detected, 262144);
  assert.equal(applied.update.state.probeOutcome, "limit");
});

test("selectContextWindow rejects out-of-range values", () => {
  for (const bad of [5, 1023, 10_000_001, 1.5, Number.NaN]) {
    assert.throws(() => selectContextWindow({}, bad as any));
  }
});

test("clearContextWindow clears selection, detected value and probe markers", () => {
  const state: LumoState = {
    selected: 524288,
    selectedAt: "2026-12-20T00:00:00.000Z",
    detected: 262144,
    probedAt: "2026-12-20T00:00:00.000Z",
    probeOutcome: "failed",
    updatedAt: "2026-12-20T00:00:00.000Z",
  };
  const update = clearContextWindow(state, NOW);
  assert.equal(update.changed, true);
  assert.deepEqual(update.state, { updatedAt: NOW.toISOString() });
});

test("clearContextWindow is a no-op when nothing is stored", () => {
  assert.equal(clearContextWindow({}, NOW).changed, false);
  assert.equal(clearContextWindow({ updatedAt: "2026-01-01T00:00:00.000Z" }, NOW).changed, false);
});

test("learnContextWindow stores a detected value and timestamp", () => {
  const update = learnContextWindow({}, 262144, NOW);
  assert.equal(update.changed, true);
  assert.equal(update.kind, "detected");
  assert.equal(update.state.detected, 262144);
  assert.equal(update.state.updatedAt, NOW.toISOString());
});

test("learnContextWindow drops an explicit selection contradicted by the API", () => {
  const initial: LumoState = { selected: 524288, detected: 262144 };
  const update = learnContextWindow(initial, 131072, NOW);
  assert.equal(update.changed, true);
  assert.equal(update.state.detected, 131072);
  assert.equal(update.state.selected, undefined);
  assert.deepEqual(initial, { selected: 524288, detected: 262144 }, "input state must not be mutated");
});

test("learning the same value again is a no-op, including a matching selection", () => {
  const detected: LumoState = { detected: 131072 };
  const sameDetected = learnContextWindow(detected, 131072, NOW);
  assert.equal(sameDetected.changed, false);
  assert.equal(sameDetected.state, detected);

  const selected: LumoState = { selected: 262144 };
  const sameSelected = learnContextWindow(selected, 262144, NOW);
  assert.equal(sameSelected.changed, false);
  assert.equal(sameSelected.state.selected, 262144);
});

test("learnContextWindow replaces a different detected value", () => {
  const update = learnContextWindow({ detected: 262144 }, 131072, NOW);
  assert.equal(update.changed, true);
  assert.equal(update.state.detected, 131072);
});

test("learnContextWindow rejects out-of-range values", () => {
  assert.throws(() => learnContextWindow({}, 12));
  assert.throws(() => learnContextWindow({}, 10_000_001));
  assert.throws(() => learnContextWindow({}, Number.NaN));
});

test("recordProbeOutcome stores outcome and timestamp, and is idempotent at the same instant", () => {
  const first = recordProbeOutcome({}, "failed", NOW);
  assert.equal(first.changed, true);
  assert.equal(first.kind, "probe");
  assert.equal(first.state.probeOutcome, "failed");
  assert.equal(first.state.probedAt, NOW.toISOString());
  assert.equal(first.state.updatedAt, NOW.toISOString());

  const same = recordProbeOutcome(first.state, "failed", NOW);
  assert.equal(same.changed, false);
  assert.equal(same.state, first.state);

  const later = new Date(NOW.getTime() + 1000);
  const laterUpdate = recordProbeOutcome(first.state, "failed", later);
  assert.equal(laterUpdate.changed, true);
  assert.equal(laterUpdate.state.probedAt, later.toISOString());
});

test("recordProbeOutcome changes when the outcome changes", () => {
  const first = recordProbeOutcome({}, "failed", NOW);
  const second = recordProbeOutcome(first.state, "accepted", NOW);
  assert.equal(second.changed, true);
  assert.equal(second.state.probeOutcome, "accepted");
});

test("isProbeOutcome recognizes only the three persisted outcomes", () => {
  assert.equal(isProbeOutcome("limit"), true);
  assert.equal(isProbeOutcome("accepted"), true);
  assert.equal(isProbeOutcome("failed"), true);
  assert.equal(isProbeOutcome("skipped"), false);
  assert.equal(isProbeOutcome(undefined), false);
  assert.equal(isProbeOutcome("accepted "), false);
});

test("applyProbeLimit foreground learns the limit and records the probe outcome", () => {
  const applied = applyProbeLimit({}, 262144, {}, NOW);
  assert.equal(applied.keptSelection, false);
  assert.equal(applied.alreadyKnown, false);
  assert.equal(applied.update.changed, true);
  assert.equal(applied.update.state.detected, 262144);
  assert.equal(applied.update.state.probeOutcome, "limit");
  assert.equal(applied.update.state.probedAt, NOW.toISOString());
});

test("applyProbeLimit foreground may replace a contradicting explicit selection", () => {
  const applied = applyProbeLimit({ selected: 524288 }, 262144, {}, NOW);
  assert.equal(applied.keptSelection, false);
  assert.equal(applied.update.state.selected, undefined);
  assert.equal(applied.update.state.detected, 262144);
});

test("applyProbeLimit foreground may replace a selection that predates the probe", () => {
  const applied = applyProbeLimit(
    { selected: 524288, selectedAt: "2026-12-21T11:59:00.000Z" },
    262144,
    { startedAt: NOW },
    NOW,
  );
  assert.equal(applied.keptSelection, false);
  assert.equal(applied.update.state.selected, undefined);
  assert.equal(applied.update.state.selectedAt, undefined);
  assert.equal(applied.update.state.detected, 262144);
});

test("applyProbeLimit treats an older selection without a timestamp as predating the probe", () => {
  const applied = applyProbeLimit({ selected: 524288 }, 262144, { startedAt: NOW }, NOW);
  assert.equal(applied.keptSelection, false);
  assert.equal(applied.update.state.selected, undefined);
  assert.equal(applied.update.state.detected, 262144);
});

test("a legacy selection without selectedAt still resolves until it is replaced or re-affirmed", () => {
  const legacy: LumoState = { selected: 524288 };
  assert.deepEqual(resolveContextWindow(legacy, undefined), {
    contextWindow: 524288,
    source: "selected",
  });
  const reaffirmed = selectContextWindow(legacy, 524288, NOW);
  assert.equal(reaffirmed.state.selectedAt, NOW.toISOString());
  const applied = applyProbeLimit(reaffirmed.state, 262144, { startedAt: NOW }, NOW);
  assert.equal(applied.keptSelection, true, "a legacy selection re-affirmed during the probe is kept");
  assert.equal(applied.update.state.selected, 524288);
});

test("applyProbeLimit keeps a selection made during a foreground probe and records the detected value", () => {
  const startedAt = new Date(NOW.getTime() - 60_000);
  const applied = applyProbeLimit(
    { selected: 524288, selectedAt: NOW.toISOString() },
    262144,
    { startedAt },
    NOW,
  );
  assert.equal(applied.keptSelection, true);
  assert.equal(applied.alreadyKnown, false);
  assert.equal(applied.update.state.selected, 524288);
  assert.equal(applied.update.state.selectedAt, NOW.toISOString());
  assert.equal(applied.update.state.detected, 262144);
  assert.equal(applied.update.state.probeOutcome, "limit");
  assert.deepEqual(resolveContextWindow(applied.update.state, undefined), {
    contextWindow: 524288,
    source: "selected",
  });
});

test("applyProbeLimit keeps a selection made at the exact probe start instant", () => {
  const applied = applyProbeLimit(
    { selected: 131072, selectedAt: NOW.toISOString() },
    262144,
    { startedAt: NOW },
    NOW,
  );
  assert.equal(applied.keptSelection, true);
  assert.equal(applied.update.state.selected, 131072);
  assert.equal(applied.update.state.detected, 262144);
});

test("applyProbeLimit background probe keeps an in-flight selection and records detected", () => {
  const startedAt = new Date(NOW.getTime() - 60_000);
  const applied = applyProbeLimit(
    { selected: 524288, selectedAt: NOW.toISOString() },
    262144,
    { background: true, startedAt },
    NOW,
  );
  assert.equal(applied.keptSelection, true);
  assert.equal(applied.update.state.selected, 524288);
  assert.equal(applied.update.state.detected, 262144);
  assert.equal(applied.update.state.probeOutcome, "limit");
});

test("applyProbeLimit background keeps an explicit selection intact", () => {
  const applied = applyProbeLimit({ selected: 524288 }, 262144, { background: true }, NOW);
  assert.equal(applied.keptSelection, true);
  assert.equal(applied.alreadyKnown, false);
  assert.equal(applied.update.changed, true);
  assert.equal(applied.update.state.selected, 524288);
  assert.equal(applied.update.state.detected, undefined);
  assert.equal(applied.update.state.probeOutcome, "limit");
  assert.equal(applied.update.state.probedAt, NOW.toISOString());
});

test("applyProbeLimit background learns when there is no explicit selection", () => {
  const applied = applyProbeLimit({ detected: 524288 }, 262144, { background: true }, NOW);
  assert.equal(applied.keptSelection, false);
  assert.equal(applied.update.state.detected, 262144);
  assert.equal(applied.update.state.probeOutcome, "limit");
});

test("applyProbeLimit reports alreadyKnown when the value was already known", () => {
  const applied = applyProbeLimit({ detected: 262144 }, 262144, {}, NOW);
  assert.equal(applied.alreadyKnown, true);
  assert.equal(applied.keptSelection, false);
  assert.equal(applied.update.state.probeOutcome, "limit");
});

test("applyProbeLimit rejects invalid limits", () => {
  assert.throws(() => applyProbeLimit({}, 12));
  assert.throws(() => applyProbeLimit({}, 10_000_001));
});

test("shouldAutoProbe only probes when nothing overrides the default", () => {
  assert.equal(shouldAutoProbe({}, undefined, NOW), true);
  assert.equal(shouldAutoProbe({ selected: 262144 }, undefined, NOW), false);
  assert.equal(shouldAutoProbe({ detected: 262144 }, undefined, NOW), false);
  assert.equal(shouldAutoProbe({}, "262144", NOW), false);
  assert.equal(shouldAutoProbe({}, "not-a-number", NOW), true);
});

test("shouldAutoProbe never retries an accepted probe automatically", () => {
  assert.equal(shouldAutoProbe({ probeOutcome: "accepted", probedAt: NOW.toISOString() }, undefined, NOW), false);
  const old = new Date(NOW.getTime() - 10 * PROBE_FAILED_RETRY_MS);
  assert.equal(shouldAutoProbe({ probeOutcome: "accepted", probedAt: old.toISOString() }, undefined, NOW), false);
});

test("shouldAutoProbe retries a failed probe at most once per 24 hours", () => {
  const within = new Date(NOW.getTime() - 60 * 60 * 1000);
  const justUnder = new Date(NOW.getTime() - PROBE_FAILED_RETRY_MS + 1);
  const exactly = new Date(NOW.getTime() - PROBE_FAILED_RETRY_MS);
  const after = new Date(NOW.getTime() - PROBE_FAILED_RETRY_MS - 1);

  assert.equal(shouldAutoProbe({ probeOutcome: "failed", probedAt: within.toISOString() }, undefined, NOW), false);
  assert.equal(shouldAutoProbe({ probeOutcome: "failed", probedAt: justUnder.toISOString() }, undefined, NOW), false);
  assert.equal(shouldAutoProbe({ probeOutcome: "failed", probedAt: exactly.toISOString() }, undefined, NOW), true);
  assert.equal(shouldAutoProbe({ probeOutcome: "failed", probedAt: after.toISOString() }, undefined, NOW), true);
});

test("shouldAutoProbe handles a failed marker without a usable timestamp", () => {
  assert.equal(shouldAutoProbe({ probeOutcome: "failed" }, undefined, NOW), true);
  assert.equal(shouldAutoProbe({ probeOutcome: "failed", probedAt: "garbage" }, undefined, NOW), true);
});

test("after /lumo-plan auto clears state, shouldAutoProbe is true again", () => {
  const accepted: LumoState = {
    probeOutcome: "accepted",
    probedAt: NOW.toISOString(),
    selected: 262144,
    detected: 131072,
  };
  const cleared = clearContextWindow(accepted, NOW);
  assert.equal(shouldAutoProbe(cleared.state, undefined, NOW), true);
});
