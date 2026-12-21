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

### Context windows and your plan

Proton advertises one context window and enforces another, and the enforced
number depends on your plan. Three values circulate for the Lumo tiers:

- `GET /v1/models` without a key answers 131,072 for every model.
- With an API key it answers 262,144 for `lumo-lite` and `lumo-max`, still
  131,072 for `apertus-15`.
- The server enforces **524,288** on the Lumo tiers (measured 2026-12-21 on a
  Visionary account: `lumo-lite` accepted 520,067 tokens and a 600,000-token
  prompt was rejected with "This model's maximum context length is 524288
  tokens"; `lumo-max` rejected 530,000 with the same text). Proton's
  announcement says Lumo Ultra, Lumo Business and Visionary get 512k; other
  paid plans are probably lower.

`apertus-15` advertises and enforces 131,072 (a 131,073-token prompt is
rejected with "This model's maximum context length is 131072 tokens"), and
that is not configurable.

The package ships 524,288 for the Lumo tiers and adapts to your account:

1. **Automatic detection on start.** When no explicit choice, detected value
or environment override is in effect, the extension sends one deliberately
oversized prompt (5,000,000 filler tokens to `lumo-lite`) and reads the
enforced limit from the 400 response. That request is rejected before
generation and is not billed; it runs in the background and never blocks
startup. The probe uses the stored `/login` API key literally first, then
`LUMO_API_KEY` only when no stored credential exists at all. Any stored
credential owns the provider, as pi's request auth does, so it never falls back
to `LUMO_API_KEY`: a stored credential whose type is not `api_key` (for example
an `oauth` entry) skips the probe with a skip message naming its type, and a
stored API key that is empty, whitespace-only or malformed skips the probe too
(a non-string stored key is reported as malformed). The probe does not resolve
templates either: if the stored key is a template (`$VAR` or `!command`), pi
resolves it for real requests but the probe cannot, so probing is skipped and
you can set the window by hand with `/lumo-plan`.

The result and its timestamp are saved in the state file:

- **limit**: the reported limit is saved as the detected value.
- **accepted**: reported and remembered. The extension never probes
  automatically again until `/lumo-plan auto` resets the state, because an
  accepted 5,000,000-token probe can be billed.
- **failed**: reported and remembered. Automatic probing retries at most once
  every 24 hours after a failure.

If you make an explicit `/lumo-plan` choice while a probe (background or
explicit) is still running, the choice is kept when the probe finishes: the
probe's limit is saved as the detected value, the selection stays in place, and
the extension reports that the explicit choice was kept. A probe can replace a
contradicting selection only if that selection existed before the probe
started, so `/lumo-plan detect` still overrides an earlier choice. A real
`lumo-lite`/`lumo-max` overflow error may still drop a contradicting choice.

2. **Learning from the API error.** If a later `lumo-lite` or `lumo-max`
request overflows, Lumo's error names the limit, and the extension saves it
and re-registers the provider. `apertus-15` overflow errors are ignored: its
131,072-token window is fixed and enforced. pi's overflow recovery compacts
and retries that turn, so a wrong guess costs one retry, not a failed session.
3. **Manual control with `/lumo-plan`.** No argument opens a picker (512k /
256k / 128k / auto / detect). Arguments work too:

```sh
/lumo-plan status      # current value, source and state file
/lumo-plan 512k        # Visionary, Lumo Ultra, Lumo Business
/lumo-plan 256k        # other paid plans
/lumo-plan 128k        # conservative
/lumo-plan auto        # clear choice, detected value and probe markers, then probe again
/lumo-plan detect      # probe now and update the stored probe outcome
```

`/lumo-plan detect` always probes immediately, even after an accepted or
failed probe, and updates the stored outcome. If a probe is already running,
it waits for that probe to finish and reports its result instead of returning
silently; each concurrent explicit caller gets that report once. Re-selecting
the value already in effect refreshes its selection timestamp, so a choice
re-affirmed while a probe is running is kept when the probe finishes.

4. **`LUMO_CONTEXT_WINDOW` environment variable** sets the Lumo-tier window
for a machine without a state file (useful in Nix or CI). Precedence is:
explicit `/lumo-plan` choice, then the environment, then the detected value,
then the 524,288 default.

The value and probe outcome are saved per machine in `~/.pi/agent/lumo.json`.
The state file is not keyed by API key: one Lumo account per machine is
assumed. It also assumes one pi session at a time per machine: each session
rewrites the whole file from the state it loaded at startup, so two sessions
running at the same time can overwrite each other's updates. Writes are atomic
(a temporary file in the same directory, then a rename over the target) so a
crash cannot leave a half-written state file; a write failure is logged and the
session continues. Power users can also
override the value from `models.json`, which sits above extension models:

```json
{
  "providers": {
    "lumo": {
      "modelOverrides": {
        "lumo-lite": { "contextWindow": 262144 },
        "lumo-max": { "contextWindow": 262144 }
      }
    }
  }
}
```

pi compacts at `contextWindow - reserveTokens` using this value, before the
provider limit is reached, and Lumo's overflow error also matches pi's
auto-compaction path.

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

- **The context window looks wrong**: run `/lumo-plan status`. A background
  probe prints its result on stderr; if it found the API key missing, run
  `/login` first, then `/lumo-plan detect`.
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
npm ci            # install dev tooling from package-lock.json
npm run typecheck # tsc --noEmit over src, extensions and tests
npm test          # node --test, native TypeScript type stripping
pi -e .           # load this checkout in a pi session
```

TypeScript is loaded directly by pi and Node's native type stripping, which
requires Node 22.18 or later; there is no build step and there are no runtime
dependencies. The typecheck covers `src`, `extensions` and `tests`.

Issues and pull requests are welcome at
<https://github.com/thebeardbe/pi-lumo>. If Lumo changes a model, a limit or a
compat flag, a bug report with the failing request and response is enough to
fix it.

## License

MIT. See [LICENSE](LICENSE).
