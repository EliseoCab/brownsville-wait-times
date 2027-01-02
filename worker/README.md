# CBP feed proxy (Cloudflare Worker)

Part of the **hybrid** data path:

| Priority | Source | Role |
|----------|--------|------|
| 1 | **This Worker** | Live CBP XML with CORS + ~2 min cache; last-good feed if CBP blips |
| 2 | GitHub Pages `data/bwt.xml` + `data/bwt-all.xml` | Actions mirrors (fast backup) |
| 3 | Free CORS proxies | Last resort if Worker and mirror both fail (homepage only) |

## Deploy (one-time, ~5 minutes)

1. Free account: https://dash.cloudflare.com/sign-up  
2. From this folder:

```bash
cd worker
npm install
npx wrangler login
npx wrangler deploy --var CBP_API_FALLBACK:1
```

3. Wrangler prints a URL like:

```text
https://brownsville-bwt.<your-subdomain>.workers.dev
```

4. Paste that URL into the site root `index.html`:

```js
const FEED_PROXY_URL = "https://brownsville-bwt.<your-subdomain>.workers.dev";
```

5. Commit and push `index.html` (and `all-ports.js`, which uses the same Worker + `/all`) so GitHub Pages picks it up.

## Check it works

```bash
# Should return CBP RSS XML
curl -sS "https://brownsville-bwt.<your-subdomain>.workers.dev" | head -c 400

# JSON health
curl -sS "https://brownsville-bwt.<your-subdomain>.workers.dev/health"

# Bypass edge cache
curl -sS "https://brownsville-bwt.<your-subdomain>.workers.dev?fresh=1" | head -c 200
```

On the live page, after hard-refresh, **Refresh times** should show **Live · CBP proxy**.

## What the Worker does

- `GET /` (or `/bwt.xml`) — Brownsville RSS with the newest report per bridge from CBP's JSON or RSS (cached ~2 minutes at the edge); same code as the `bwt-updater` Worker, see [cloudflare/README.md](../cloudflare/README.md)
- `GET /?fresh=1` — skip edge cache, hit CBP now
- `GET /all` — national land-border XML (`bwt.cbp.gov/xml/bwt.xml`, cached ~3 minutes; used by the homepage's Other U.S. ports section)
- `GET /all?fresh=1` — skip edge cache for the national feed
- `GET /health` — small JSON status (includes rate-limit config)
- `POST /checkins` — `kind: wait` (minutes report) or `kind: pin` (location for the line map)
- `GET /checkins/summary` — 45-minute wait medians by bridge + lane
- `GET /checkins/heat` — recent location pins for the queue heatmap
- `OPTIONS` — CORS preflight
- **Cron every 5 min** — re-fetch CBP so the cache stays warm
- **Cron at :15/:30/:45** — retained extra triggers that run the same refreshes
- If CBP is down, serves the last good feed (up to ~30 minutes old) instead of failing

## Security

- **Secret hygiene:** `X_BEARER_TOKEN` stays in Wrangler secrets only (never in git / Pages JS)
- **CORS allowlist:** `https://eliseocab.github.io` + localhost preview origins (unknown Origins are not reflected)
- **Security headers** on every response: `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `X-Frame-Options`, `Cross-Origin-Resource-Policy`
- **Per-IP rate limits** (Cache API, best-effort per edge):

| Route | Limit |
|-------|--------|
| `GET /x/dfolaredo?fresh=1` | 45 / minute (saved posts only) |
| `GET /x/dfolaredo` | 45 / minute |
| `GET /?fresh=1` | 20 / minute |
| `GET /` (cached feed) | 90 / minute |
| `GET /all?fresh=1` | 12 / minute |
| `GET /all` (cached national feed) | 60 / minute |
| `GET /health` | 60 / minute |
| `POST /checkins` | 6 / hour |
| `GET /checkins/summary` | 60 / minute |

Over-limit requests return **429** with `Retry-After` and `X-RateLimit-*` headers.

## Redeploy after code changes

```bash
cd worker
npx wrangler deploy --var CBP_API_FALLBACK:1
```

Without `--var CBP_API_FALLBACK:1` the Worker reads only CBP's RSS, not its JSON.

No need to change `FEED_PROXY_URL` unless the workers.dev hostname changes.

## @DFOLaredo posts (`/x/dfolaredo`)

The Worker exposes latest posts for the page carousel:

Public requests only read saved posts; fresh=1 does not refresh X. The five-minute cron refreshes X at :00 and :30 and saves the result in the existing D1 database and Cache API.

```text
GET https://brownsville-bwt.borderwait.workers.dev/x/dfolaredo
```

### Secret (required)

Use an **X API Bearer Token** (not the API Key / API Key Secret):

1. https://developer.x.com/en/portal/dashboard  
2. Your App → **Keys and tokens** → **Bearer Token** → copy  
3. Store it:

```bash
cd worker
npx wrangler secret put X_BEARER_TOKEN
# paste the Bearer Token when prompted (no quotes)
npx wrangler secret list   # should show X_BEARER_TOKEN
npx wrangler deploy --var CBP_API_FALLBACK:1
```

### Check

```bash
curl -sS "https://brownsville-bwt.borderwait.workers.dev/health"
# hasXBearer should be true

curl -sS "https://brownsville-bwt.borderwait.workers.dev/x/dfolaredo?fresh=1" | head -c 400
# should return JSON with ok:true and posts[]
```

If you see `401 Unauthorized`, the secret name is fine but the token value is wrong or the app lacks read access.
