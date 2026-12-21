# Changelog

## [0.2.0] - 2026-12-21

- Add automatic context-window detection per account. On first start without a
  saved value the extension sends one oversized probe to `lumo-lite` (a
  rejection is free and names the enforced limit) and saves the result in
  `~/.pi/agent/lumo.json`.
- Learn the limit from any Lumo context-overflow error at runtime and apply it
  immediately, so a lower-tier plan self-corrects after one recovery retry.
- Add `/lumo-plan` to show or set the Lumo-tier context window (`512k`, `256k`,
  `128k`, `auto`, `detect`, `status`).
- Add the `LUMO_CONTEXT_WINDOW` environment override.
- Split the provider catalog and context logic into `src/lumo-core.ts`, covered
  by 21 unit tests.

## [0.1.2] - 2026-12-21

- Correct the context windows to the limits the API enforces: 524288 for
  `lumo-lite` and `lumo-max`. The server accepts prompts up to 524288 tokens
  and rejects larger ones with an explicit maximum-context error; 0.1.1 had
  raised the window only to the 262144 that `GET /v1/models` advertises.

## [0.1.1] - 2026-12-21

- Raise the context window of `lumo-lite` and `lumo-max` to 262144, the value
  `GET /v1/models` reports once authenticated. The unauthenticated listing
  claims 131072 for every model, which was wrong for the two Lumo tiers.
  `apertus-15` stays at 131072, which it enforces.

## [0.1.0] - 2026-12-18

First release.

- Registers Proton's official Lumo API as the `lumo` provider, reusing pi's
  built-in OpenAI Chat Completions implementation for streaming, tool calls,
  cancellation and usage accounting.
- Ships the three models the API lists: `lumo-lite`, `lumo-max` and
  `apertus-15`, all 131072 context with a 32768 output request size, text and
  image input.
- Maps pi's thinking levels onto Lumo's `reasoning_effort` values for the two
  Lumo tiers and hides `minimal` and `low`, which the API does not offer.
  `apertus-15` returns no reasoning, so it gets no thinking levels.
- Sets the compatibility flags the endpoint needs: `max_tokens` instead of
  `max_completion_tokens`, no `store`, no long prompt-cache retention, no
  developer role.
