# Feedline API

Batch article extraction + RSS/Atom/JSON-Feed ingestion for newsletter and feed
pipelines. Give it a list of article URLs — or a whole feed — and get back each
article's `title`, `author`, `published_at`, `image` and clean Markdown body in
one call.

> **This API is sold through api.market only.** Every call must go through the
> api.market gateway, which meters and bills it. The backend origin is private
> and rejects any request that does not come through the gateway.

- **Endpoints (via api.market):**
  - `POST https://prod.api.market/api/v1/inducive/feedline/extract`
  - `POST https://prod.api.market/api/v1/inducive/feedline/feed`
- **Auth:** send your api.market key in the `x-api-market-key` header.
- **Billing unit:** one **article** extracted. The backend reports the count
  with the `X-Magicapi-Billing: API=N` header; failed and summary-only items are
  free. Plans meter in articles, not requests.
- **Cost to us:** pure fetch + parse in the request path — **no LLM call**, so
  marginal cost ≈ $0. Runs as a Cloudflare Worker.
- **Listing:** https://api.market/store/inducive/feedline

The origin `feedline.inducive.ai` is **not a public endpoint** — it is the
backend api.market calls. Calling it directly returns
`401 {"error":"Use this API through https://api.market/store/inducive/feedline"}`.
Only `GET /health` is public.

## /extract — batch article extraction

```bash
curl -X POST https://prod.api.market/api/v1/inducive/feedline/extract \
  -H "x-api-market-key: <your key>" \
  -H "content-type: application/json" \
  -d '{"urls":["https://github.blog/2023-11-08-the-state-of-open-source-and-ai/"]}'
```

## /feed — full-text extraction from a feed

```bash
curl -X POST https://prod.api.market/api/v1/inducive/feedline/feed \
  -H "x-api-market-key: <your key>" \
  -H "content-type: application/json" \
  -d '{"feeds":["https://github.blog/feed/"]}'
```

## Response

`/extract` returns `{ urls_requested, articles: [{url, title, author,
published_at, image, description, markdown, word_count}], articles_count,
errors }`. `/feed` additionally returns `feeds: [{feed, title, item_count}]` and
per-article `full_text` (`true` when the full article body was extracted, `false`
when only the feed's own summary was available).

## How it works

1. The api.market gateway authenticates the caller, meters the call, and
   forwards it to the backend with a shared secret header.
2. The Worker verifies that header; without it the request is rejected (401).
3. The Worker fetches target URLs with a browser-like user-agent (10 s timeout,
   5 MB cap) after refusing private / loopback / link-local / internal addresses.
4. Articles are parsed with a self-contained `htmlparser2` pipeline extended
   with RSS 2.0 / Atom / JSON Feed discovery and normalized per-item extraction.

## Security

- Only `GET /health` is public. Every other route requires the shared secret the
  api.market gateway injects (`x-inducive-feedline-secret`), else 401.
- The secret lives only as a Cloudflare Worker secret (`GATEWAY_SECRET`) and in
  the api.market Seller Console backend-auth config — never in git.
- SSRF guard: only `http`/`https`; localhost, private (RFC1918), link-local,
  loopback, and Cloudflare-internal hosts are refused; redirects re-validated.

## Build & deploy

```bash
npm install
npm run build
printf '%s' "$GATEWAY_SECRET" | npx wrangler secret put GATEWAY_SECRET
npx wrangler deploy
```

## Pricing (set 2026-12-20, before any subscriber)

Per-article plans. See the api.market store page for the live selector.

| Plan | Kind | Price | Articles/mo | $/1,000 | Overage |
| --- | --- | --- | --- | --- | --- |
| Free | trial (one-time) | $0 | 250 | — | stops |
| Starter | monthly | $19 | 15,000 | $1.27 | $0.0015/article |
| Pro | monthly | $49 | 50,000 | $0.98 | $0.0010/article |
| Business | monthly | $99 | 120,000 | $0.83 | $0.0008/article |
