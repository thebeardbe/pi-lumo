import assert from "node:assert/strict";
import { test } from "node:test";

import {
  LUMO_BASE_URL,
  probeContextLimit,
  PROBE_MAX_TOKENS,
  PROBE_MODEL,
  PROBE_TOKENS,
} from "../src/lumo-core.ts";

function fakeFetch(response: { ok?: boolean; status?: number; body: string }): {
  fetchImpl: typeof fetch;
  calls: { url: string; init: RequestInit }[];
} {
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

test("probe sends one oversized lumo-lite request with the API key", async () => {
  const { fetchImpl, calls } = fakeFetch({
    ok: false,
    status: 400,
    body: '{"error":{"message":"This model\'s maximum context length is 262144 tokens."}}',
  });
  const result = await probeContextLimit("test-key", { fetchImpl, tokens: 3 });
  assert.deepEqual(result, { kind: "limit", contextWindow: 262144 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${LUMO_BASE_URL}/chat/completions`);
  assert.equal(calls[0].url, "https://lumo-api.proton.me/v1/chat/completions");
  assert.equal(calls[0].init.method, "POST");
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer test-key");
  assert.equal(headers["Content-Type"], "application/json");

  const sent = JSON.parse(String(calls[0].init.body));
  assert.equal(sent.model, PROBE_MODEL);
  assert.equal(sent.model, "lumo-lite");
  assert.equal(sent.max_tokens, PROBE_MAX_TOKENS);
  assert.equal(sent.max_tokens, 4);
  assert.equal(sent.reasoning_effort, "none");
  assert.equal(sent.messages.length, 1);
  assert.equal(sent.messages[0].role, "user");
  assert.equal(sent.messages[0].content, `Reply with OK.\n${" a".repeat(3)}`);
});

test("probe of the default size pads above every known tier", async () => {
  const { fetchImpl, calls } = fakeFetch({
    ok: false,
    status: 400,
    body: "maximum context length is 524288 tokens",
  });
  const result = await probeContextLimit("k", { fetchImpl });
  assert.deepEqual(result, { kind: "limit", contextWindow: 524288 });
  const sent = JSON.parse(String(calls[0].init.body));
  assert.equal(sent.messages[0].content.length, "Reply with OK.\n".length + PROBE_TOKENS * 2);
  assert.equal(PROBE_TOKENS, 5_000_000);
});

test("probe reads the limit out of a 400 body even with comma formatting", async () => {
  const { fetchImpl } = fakeFetch({
    ok: false,
    status: 400,
    body: "maximum context length is 1,048,576 tokens",
  });
  assert.deepEqual(await probeContextLimit("k", { fetchImpl, tokens: 2 }), {
    kind: "limit",
    contextWindow: 1048576,
  });
});

test("an accepted probe reports it and marks the account as above the probe size", async () => {
  const { fetchImpl } = fakeFetch({ ok: true, status: 200, body: '{"choices":[]}' });
  const result = await probeContextLimit("k", { fetchImpl, tokens: 7 });
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") {
    assert.match(result.detail, /7-token prompt was accepted/);
    assert.match(result.detail, /more than that/);
  }
  assert.equal("contextWindow" in result, false);
});

test("a non-limit 400 is reported as failed with HTTP status and body excerpt", async () => {
  const { fetchImpl } = fakeFetch({ ok: false, status: 400, body: "malformed request" });
  const result = await probeContextLimit("k", { fetchImpl, tokens: 2 });
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") {
    assert.match(result.detail, /HTTP 400/);
    assert.match(result.detail, /malformed request/);
  }
});

test("out-of-range limits in a rejection body are failures, not limits", async () => {
  const { fetchImpl } = fakeFetch({
    ok: false,
    status: 400,
    body: "maximum context length is 12 tokens",
  });
  const result = await probeContextLimit("k", { fetchImpl, tokens: 2 });
  assert.equal(result.kind, "failed");
});

test("HTTP failures never throw and report the status", async () => {
  for (const status of [401, 429, 500, 503]) {
    const { fetchImpl } = fakeFetch({ ok: false, status, body: `error ${status}` });
    const result = await probeContextLimit("k", { fetchImpl, tokens: 2 });
    assert.equal(result.kind, "failed");
    if (result.kind === "failed") assert.match(result.detail, new RegExp(`HTTP ${status}`));
  }
});

test("network errors never throw and report the error message", async () => {
  const rejecting = (async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch;
  const result = await probeContextLimit("k", { fetchImpl: rejecting, tokens: 2 });
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.match(result.detail, /network down/);
});

test("synchronous fetch throws and body read failures are reported as failed", async () => {
  const throwing = (() => {
    throw new Error("sync boom");
  }) as unknown as typeof fetch;
  const syncResult = await probeContextLimit("k", { fetchImpl: throwing, tokens: 2 });
  assert.equal(syncResult.kind, "failed");
  if (syncResult.kind === "failed") assert.match(syncResult.detail, /sync boom/);

  const bodyThrowing = (async () =>
    ({
      ok: false,
      status: 400,
      text: async () => {
        throw new Error("body read failed");
      },
    }) as unknown as Response) as typeof fetch;
  const bodyResult = await probeContextLimit("k", { fetchImpl: bodyThrowing, tokens: 2 });
  assert.equal(bodyResult.kind, "failed");
  if (bodyResult.kind === "failed") assert.match(bodyResult.detail, /body read failed/);
});
