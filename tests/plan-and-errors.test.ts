import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_CONTEXT_WINDOW,
  MIN_CONTEXT_WINDOW,
  parseContextLimit,
  parsePlanCommand,
  PLAN_CHOICES,
} from "../src/lumo-core.ts";

test("parses every documented /lumo-plan argument", () => {
  assert.deepEqual(parsePlanCommand(""), { action: "menu" });
  assert.deepEqual(parsePlanCommand("   "), { action: "menu" });
  assert.deepEqual(parsePlanCommand("\t"), { action: "menu" });
  assert.deepEqual(parsePlanCommand("status"), { action: "status" });
  assert.deepEqual(parsePlanCommand("auto"), { action: "auto" });
  assert.deepEqual(parsePlanCommand("detect"), { action: "detect" });
  assert.deepEqual(parsePlanCommand("512k"), { action: "set", value: 524288 });
  assert.deepEqual(parsePlanCommand("256k"), { action: "set", value: 262144 });
  assert.deepEqual(parsePlanCommand("128k"), { action: "set", value: 131072 });
  assert.deepEqual(parsePlanCommand("200000"), { action: "set", value: 200000 });
});

test("plan arguments are trimmed and case-insensitive", () => {
  assert.deepEqual(parsePlanCommand("  STATUS "), { action: "status" });
  assert.deepEqual(parsePlanCommand("Auto"), { action: "auto" });
  assert.deepEqual(parsePlanCommand("DETECT"), { action: "detect" });
  assert.deepEqual(parsePlanCommand(" 256K "), { action: "set", value: 262144 });
});

test("raw token counts accept the sane boundaries", () => {
  assert.deepEqual(parsePlanCommand(String(MIN_CONTEXT_WINDOW)), { action: "set", value: 1024 });
  assert.deepEqual(parsePlanCommand(String(MAX_CONTEXT_WINDOW)), { action: "set", value: 10_000_000 });
});

test("unknown or out-of-range arguments throw with the argument in the error", () => {
  for (const argument of ["bogus", "5", "1023", "10000001", "1.5", "-262144", "512 k", "auto now"]) {
    assert.throws(
      () => parsePlanCommand(argument),
      (error: unknown) => error instanceof Error && error.message.includes(argument),
      `expected ${JSON.stringify(argument)} to be rejected`,
    );
  }
});

test("menu plan choices cover the three plan tiers", () => {
  assert.deepEqual(
    PLAN_CHOICES.map((choice) => [choice.key, choice.value]),
    [
      ["512k", 524288],
      ["256k", 262144],
      ["128k", 131072],
    ],
  );
});

test("parses the enforced limit from Lumo's overflow error", () => {
  assert.equal(
    parseContextLimit(
      `400: {"message":"This model's maximum context length is 524288 tokens. However, your prompt contains at least 524289 input tokens, which exceeds this limit even without any output tokens. Please reduce the length of the input prompt. (parameter=input_tokens, value=524289)","type":"BadRequestError"}`,
    ),
    524288,
  );
  assert.equal(parseContextLimit("This model's maximum context length is 131072 tokens."), 131072);
  assert.equal(parseContextLimit("maximum context length is 1,048,576 tokens"), 1048576);
  assert.equal(parseContextLimit("THIS MODEL'S MAXIMUM CONTEXT LENGTH IS 262144 TOKENS"), 262144);
});

test("context limit parsing accepts only sane boundary values", () => {
  assert.equal(parseContextLimit("maximum context length is 1024 tokens"), 1024);
  assert.equal(parseContextLimit("maximum context length is 10000000 tokens"), 10_000_000);
  assert.equal(parseContextLimit("maximum context length is 1023 tokens"), undefined);
  assert.equal(parseContextLimit("maximum context length is 10000001 tokens"), undefined);
});

test("ignores error text that does not name a valid context limit", () => {
  assert.equal(parseContextLimit(undefined), undefined);
  assert.equal(parseContextLimit(null), undefined);
  assert.equal(parseContextLimit(""), undefined);
  assert.equal(parseContextLimit("429 rate limited"), undefined);
  assert.equal(parseContextLimit("maximum context length is many tokens"), undefined);
  assert.equal(parseContextLimit("maximum context length is 12 tokens"), undefined);
  assert.equal(parseContextLimit("maximum context length is -131072 tokens"), undefined);
  assert.equal(parseContextLimit("maximum context length is 131072.5 tokens"), undefined);
  assert.equal(parseContextLimit("context length is 262144 tokens"), undefined);
});
