# Changelog

## [0.2.1] - 2026-12-21

- Limit error-based context learning to `lumo-lite` and `lumo-max`; ignore
  `apertus-15` overflow errors, whose fixed 131072-token window never changes.
- Keep an explicit `/lumo-plan` choice made while a probe is in flight: a
  background or explicit probe can replace only a selection that existed before
  the probe started, and otherwise records the learned value as detected while
  leaving the selection in place. Lumo-tier overflow errors still replace a
  contradicting choice.
- Use the stored `/login` API key literally for the probe first, then
  `LUMO_API_KEY`; a stored key written as a template (`$VAR` or `!command`) is
  not resolved by the probe and probing is skipped with one clear log line. A
  stored API key that is empty, whitespace-only or malformed (non-string) also
  skips probing without falling back to `LUMO_API_KEY` or throwing.
- Persist the probe outcome and timestamp in `~/.pi/agent/lumo.json`. Automatic
  probing skips explicit choices, detected values and environment overrides;
  never retries an accepted probe until `/lumo-plan auto`; retries a failed
  probe at most once every 24 hours; and `/lumo-plan auto` clears the
  selection, detected value and probe markers before probing again.
- Make `/lumo-plan detect` await an in-flight probe and report its result
  instead of returning silently, reporting the outcome once to each concurrent
  explicit caller (including when an explicit `/lumo-plan detect` joins an
  in-flight probe) without re-applying the state.
- Re-affirming the current `/lumo-plan` value refreshes its selection
  timestamp and persists it, so a choice re-affirmed while a probe is in
  flight is kept when the probe finishes.
- Report each probe result once per caller (one stderr line without a UI, one
  notification with a UI); include `tests` in the typecheck, pin `@types/node`
  to 22, and note the concurrent-session state-file caveat in the README.
- Write the state file atomically with a temporary file and rename.
- Add a TypeScript typecheck gate, `package-lock.json`, `npm ci` and typecheck
  to CI, a tag/version check before publishing, and require Node 22.18 or later
  for native TypeScript type stripping.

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
