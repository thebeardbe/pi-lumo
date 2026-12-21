# pi-lumo

Proton's official [Lumo API](https://developer.proton.me/lumo-api) as a model
provider for [pi](https://pi.dev/). One API key, no proxy, no Proton account
session: the extension points pi at `https://lumo-api.proton.me/v1` and lets
pi's built-in OpenAI Chat Completions implementation do the rest.

## Install

```sh
pi install npm:pi-lumo
```

Or try it for one run without installing:

```sh
pi -e npm:pi-lumo
```

## Authenticate

1. In the Lumo app, open the API page, add credits and create an API key.
2. Run `/login` in pi and pick **Proton Lumo**, then paste the key.

The key is stored in `~/.pi/agent/auth.json` like any other provider. Exporting
`LUMO_API_KEY` works too and takes effect when no key is stored.

## Models

| Model | Context | Max output | Thinking | Images | Input / output / cached input per 1M tokens |
|---|---|---|---|---|---|
| `lumo-lite` | 524,288 | 32,768 | off, medium, high, max | yes | 0.25 / 1 / 0.03 credits |
| `lumo-max` | 524,288 | 32,768 | off, medium, high, max | yes | 1.50 / 5 / 0.30 credits |
| `apertus-15` | 131,072 | 32,768 | none | yes | not priced yet, shown as 0 |

All three support chat, function calling and vision. Prompt caching is
reported by the API (`prompt_tokens_details.cached_tokens`) and billed at the
cached input rate on the two Lumo tiers.

### Context windows

The context numbers above are the limits the API actually enforces. Three
different numbers circulate:

- `GET /v1/models` without a key answers 131,072 for every model.
- With an API key it answers 262,144 for the two Lumo tiers, still 131,072 for
  `apertus-15`.
- The server enforces 524,288 on the Lumo tiers. Measured 2026-12-20:
  `lumo-lite` accepted prompts of 150,067, 260,067, 270,067 and 520,067 tokens,
  then rejected 600,000 with "This model's maximum context length is 524288
  tokens"; `lumo-max` rejected 530,000 with the same text. `apertus-15` rejects
  131,073 with "This model's maximum context length is 131072 tokens".

The package uses the enforced numbers. Another account may be capped lower;
Lumo's overflow error matches pi's overflow detection, so pi compacts and
retries instead of failing hard.

### Thinking levels

On `lumo-lite` and `lumo-max`, Lumo accepts `reasoning_effort` values of
`none`, `medium`, `high` and `max`. pi's `off` maps to `none`, and `minimal`
and `low` are hidden in `/thinking` because the API has no equivalent.
`/thinking max` is available and Lumo's reasoning shows up as thinking blocks.

`apertus-15` accepts `reasoning_effort` with HTTP 200 but returns no reasoning
field and zero reasoning tokens at any level, so pi offers no thinking levels
for it.

### Cost display

Lumo bills in credits at **1 credit = 1 EUR**. pi's cost fields are USD per
million tokens and pi has no currency setting, so the euro rates are stored
unchanged: the footer prints a `$` glyph, but the digits are your euros. The
total is therefore right in euros and does not drift with exchange rates, while
providers that really bill in USD (DeepSeek, Google) stay right too.

`apertus-15` has no published price; the Lumo API dashboard reports its usage
as "Not priced yet", so its rates are zero and sessions on it report no cost.

## Compatibility notes

The extension overrides four defaults pi would otherwise infer for an unknown
OpenAI-compatible endpoint:

- `maxTokensField: "max_tokens"` - the API documents `max_tokens`, not
  `max_completion_tokens`.
- `supportsStore: false` - there is no `store` request field.
- `supportsLongCacheRetention: false` - no 24h prompt-cache retention.
- `supportsDeveloperRole: false` - system messages must use the `system` role.

`supportsReasoningEffort: true` is set explicitly so `reasoning_effort` is
always sent from the thinking-level map.

Streaming responses carry Lumo-specific events (`chat.tool_call`,
`chat.tool_result`, `lumo.image_data`) next to the OpenAI chunks. pi ignores
chunks without a `choices` array, so they pass through harmlessly.

`max_tokens` of 32768 is accepted by all three models. The API publishes no
per-model ceiling; larger values are accepted too (524288 answered), while
999999 is rejected with a generic server error. pi clamps the value to the
context room left anyway.

## Troubleshooting

- **The models show up as unusable**: no key is stored and `LUMO_API_KEY` is
  unset. Run `/login`, or `pi auth check --provider lumo`.
- **`/thinking low` or `minimal` missing**: intentional, Lumo has no such
  levels.
- **Requests refused with a privacy-sounding message**: Lumo refuses prompts
  that look like credential or environment exfiltration. Rephrase the request
  rather than loosening your config.

## Related projects

- **`rebehzat/pi-lumo`** is a different extension that happens to share this
  name. It calls Lumo's private web API (`https://lumo.proton.me/api/ai/v1`)
  with a Proton account session cookie read out of Firefox, Chrome, Chromium or
  Safari, and is installed from git, not npm. This package uses the official
  Lumo API with an API key. Both register the provider id `lumo` with the same
  model ids, so install only one of them.
- **`pi-lumo-tamer`** targets the `lumo-tamer` local proxy, which also relies
  on account tokens and is now marked obsolete by its own author.
- **Lumo Code** is Proton's own terminal coding agent built on the Lumo API.

## Development

```sh
npm test          # node --test, no dependencies, no build step
pi -e .           # load this checkout in a pi session
```

TypeScript is loaded directly by pi; there is no build step and there are no
runtime dependencies.

Issues and pull requests are welcome at
<https://github.com/thebeardbe/pi-lumo>. If Lumo changes a model, a limit or a
compat flag, a bug report with the failing request and response is enough to
fix it.

## License

MIT. See [LICENSE](LICENSE).
