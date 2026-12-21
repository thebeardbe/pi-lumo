# Changelog

## [0.1.1] - 2026-12-21

- Correct the context windows to the limits the API enforces: 524288 for
  `lumo-lite` and `lumo-max`, 131072 for `apertus-15`. `GET /v1/models`
  under-reports the Lumo tiers (131072 without a key, 262144 with one) while
  the server accepts up to 524288 and rejects larger prompts with an explicit
  maximum-context error.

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
