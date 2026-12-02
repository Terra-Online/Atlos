# Search Worker (Cloudflare Worker)

Cloudflare Worker service for OEM map search.

Search behavior:

- Case-insensitive for both simple keyword search and advanced grouped search.
- Locale-aware index loading (`locale` query param), with frontend fallback to `en-US` for UI-only locales.

## Endpoints

- `GET /health`
- `GET /search?q=<keyword>&limit=<n>&locale=<locale>`

Response payload:

```json
{
  "hits": [
    {
      "pointId": "...",
      "typeKey": "...",
      "typeMain": "...",
      "regionKey": "...",
      "subregionId": "...",
      "body": "...",
      "score": 12.3
    }
  ]
}
```

## Setup

1. Install dependencies

```bash
cd oem-search
pnpm install
```

Before deploying Worker, prebuild docs index in the web app project root:

```bash
cd ..
pnpm data search-index
```

If files text should be fetched from R2 during index build:

```bash
OEM_SEARCH_R2_BASE="https://<your-cdn-base>" pnpm data search-index
```

2. Configure `wrangler.toml`

- `INDEX_DOCS_URL` is the public URL template for prebuilt v2 columnar search shards, such as `/search/docs/v2/{locale}.json` on the CDN.
- A URL pointing to one v2 `.json` file without a `{locale}` placeholder uses single-index mode.
- `ALLOW_ORIGIN`: allowed CORS origin (or `*`).

3. Local dev

```bash
pnpm dev
```

Run type checks before deploy:

```bash
pnpm type-check
```

4. Deploy

```bash
pnpm run deploy
```

## Main-site search

The main site loads its local prebuilt index and falls back to marker data.
This Worker remains an independent search API; it is not called by the main site.
