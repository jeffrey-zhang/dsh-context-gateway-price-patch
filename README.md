# dsh-context gateway price patch

A local stopgap that makes [dsh-context](https://github.com/bowenliang123/dsh-context) price models served by a self-hosted gateway from the gateway's **own price list**, instead of guessing by name from models.dev.

> Status: temporary workaround. The proper fix is an upstream price-source feature (see [issue #289](https://github.com/bowenliang123/dsh-context/issues/289)). Re-run this script after every dsh-context update.

## Why

dsh-context estimates cost from [models.dev](https://models.dev) by `(provider, model)` name. Self-hosted gateways (LiteLLM, OpenRouter-compatible proxies, ...) usually expose provider/model ids that models.dev does not know, so their sessions stay **unpriced** (Context Insights shows "0 of N sessions priced").

Most such gateways already declare authoritative prices:

| Gateway type | Price source | Example |
| --- | --- | --- |
| Exposes model pricing | fetch a price table | LiteLLM `/v1/model/info`; OpenRouter `/api/v1/models` |
| Reports per-request cost | response fields | LiteLLM `usage.cost`, `x-litellm-response-cost` |
| Neither | static table / models.dev | vLLM, plain reverse proxies, Azure APIM, ... |

dsh-context only replays the durable session log (tokens only), so this patch uses the **price-table** route: it fetches the gateway's model prices, converts them to USD per 1M tokens, and merges them into the plugin's price book.

## Requirements

- Node.js 20+
- `curl`
- dsh-context installed in a DSH profile, e.g. `~/.dsh/profiles/desktop/node_modules/dsh-context`~
- The gateway API key available through DSH credentials (`~/.dsh/.credentials.yaml` refs) or an environment variable

## Quick start

Run with no arguments for a LiteLLM gateway configured in the DSH profile (provider, base URL and credential reference are auto-detected from `cordis.patch.yml`):

```bash
node apply-dsh-context-cost-patch.cjs
```

Other sources:

```bash
# OpenRouter (or an OpenRouter-compatible proxy)
node apply-dsh-context-cost-patch.cjs --source=openrouter \
  --gateway=https://openrouter.ai --provider=openrouter --api-key-env=OPENROUTER_API_KEY

# Any gateway with a JSON pricing endpoint (see price-source.example.json)
node apply-dsh-context-cost-patch.cjs --source=generic \
  --config=price-source.example.json --provider=my-gateway

# Gateways without a pricing endpoint: static table
node apply-dsh-context-cost-patch.cjs --source=static \
  --input=static-prices.example.json --provider=my-gateway
```

Then **restart DSH** so the patched host bundle is loaded.

Useful flags: `--profile=<name>` (DSH profile, default `desktop`), `--out=<file>`, `--map=<file>` (rename gateway model ids to DSH model ids), `--no-patch` (only regenerate prices), `--help`.

## What it changes

1. Writes `~/.dsh/storages/dsh-context/price-overrides.json` (USD per 1M tokens, provider → model → `{hit, miss, write, out}`).
2. Patches `<profile>/node_modules/dsh-context/lib/index.js` with three insertions:
   - a merge helper that reads `price-overrides.json` and merges it into the price book;
   - two `await` calls after the book is loaded from disk and after models.dev refreshes.
   The original file is backed up next to it as `index.js.dshcost-bak`; the patch is idempotent (marker `dsh-context-local-price-override`).

## After a dsh-context update

1. Update the plugin (DSH plugin manager / pnpm).
2. Re-run this script — it detects the fresh bundle, backs it up, re-applies the patch, and refreshes prices.
3. Restart DSH.

If the script fails with `anchor count mismatch`, the plugin internals changed: update this patch or switch to the upstream PR.

## Rollback

```bash
cp ~/.dsh/profiles/desktop/node_modules/dsh-context/lib/index.js.dshcost-bak \
   ~/.dsh/profiles/desktop/node_modules/dsh-context/lib/index.js
```

Restart DSH. `price-overrides.json` can stay; it is only read by the patched bundle.

## Security

- The API key is read at runtime from DSH credentials or an environment variable and passed to `curl` through stdin (never on the command line, never written to disk by this script).
- No secrets or private endpoints are stored in this repository; the example files are placeholders.
- The patch only reads a local JSON file; it does not send data anywhere.

## Limitations

- Cost is an estimate: **model price × tokens**. For a single-deployment LiteLLM gateway it matches the gateway's own `usage.cost` exactly; dynamic routing or per-request surcharges can drift.
- Exact per-request cost would need a DSH core change to carry `usage.cost` into the session log (see issue #289).
- Prices are flat rates: gateway prices do not get the DeepSeek peak/off-peak 2× treatment.

## License

MIT
