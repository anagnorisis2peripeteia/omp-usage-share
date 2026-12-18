# Usage shares for omp

Select one model and let omp choose between your plans for it. No extra model calls. Tested with omp **19.8.2**. The extension runs on stock omp. The [native branch](https://github.com/anagnorisis2peripeteia/oh-my-pi/tree/feat/usage-share-roles) is an alternative, not a prerequisite.

## Install

```sh
omp install git:github.com/anagnorisis2peripeteia/omp-usage-share
```

Use two existing, authenticated model aliases in your agent directory’s `config.yml`. Replace the example provider names with the ones that serve your model. Keep other settings in those sections.

```yaml
modelRoles:
  default: usage-share/deepseek
  ds-a: provider-a/deepseek-v4-pro
  ds-b: provider-b/deepseek-v4-pro
retry:
  modelFallback: true
  rateLimitWalksChain: true
  fallbackChains:
    default: [openai-codex/gpt-6-luna]
```

Create `usage-share.json` beside `config.yml` (normally under `~/.omp/agent`), then start a new session:

```json
{ "deepseek": { "@ds-a": 70, "@ds-b": 40 } }
```

Use `usage-share/deepseek` in the model picker or a fallback chain. Selecting a child directly bypasses its share.

## What counts

- The numbers are independent percentages of the provider’s allowance, not traffic weights. At 35% total usage, a 70% share is half gone. Other work on the same meter counts, and providers can report late.
- On first use or a cold cache, compare **fraction of the period elapsed − fraction of the share used**. The tightest applicable timed window wins within a plan; the plan with the largest surplus wins across plans. Ties keep the current plan. A limit without a reliable clock still caps usage.
- A warm or unknown cache keeps the current plan unless a limit is reached. Any exhausted share, including a daily or monthly one, rules out that plan. If every plan is capped, omp handles normal fallback. A provider quota error can rotate to another plan only before any output.
- Stock extensions cannot query the live cache flag. This one uses omp’s cache calculation on recorded replies and refreshes. A long tool call or a decision to stop warming does not itself mean cold. The native branch sees in-flight refreshes and live prompt changes too.
- No usage report means no measurable cap. Use a separate provider per plan: if omp reports multiple accounts for one provider, the extension skips the whole provider when any reported account is capped. The native version can skip individual accounts.

## Development

```sh
bun install --frozen-lockfile
bun run check
bun test test/
OMP_TEST_BIN="$(command -v omp)" bun test test/cli.test.ts
```

The CLI tests use temporary profiles and local HTTP servers. They do not need subscriptions.
