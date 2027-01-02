# Brownsville Port of Entry · Wait Times

A clean viewer for CBP border wait times at Brownsville, Texas bridges:

- B&M — Brownsville & Matamoros Bridge (México: Puente Viejo)
- Gateway — International Gateway Bridge (México: Puente Nuevo)
- Los Indios — Free Trade Bridge (México: Puente Los Indios / Lucio Blanco)
- Veterans — Veterans Bridge at Los Tomates (México: Puente Los Tomates)

## Live site

**https://brownsvillewaittimes.com/**

Other U.S. ports are a collapsed section on the [homepage](https://brownsvillewaittimes.com/?ports=all#all-ports) — live CBP times for every land crossing, nearest first, with Mexico / Northern filters. `/all-ports/` redirects there.

Nearby amenities (static community guides, not CBP) for B&M, Gateway, Veterans International, and Los Indios:

- [B&amp;M](https://brownsvillewaittimes.com/bm/)
- [Gateway](https://brownsvillewaittimes.com/gateway/)
- [Los Indios](https://brownsvillewaittimes.com/los-indios/)
- [Veterans](https://brownsvillewaittimes.com/veterans/)

## How data stays fresh (hybrid)

Browsers cannot call `bwt.cbp.gov` directly (**CORS**). This project uses two layers:

| Priority | Source | Role |
|----------|--------|------|
| **1** | **Cloudflare Worker** ([`worker/`](worker/)) | Live CBP XML with CORS + ~2 min cache; last-good feed if CBP blips |
| **2** | **GitHub Actions** → [`data/bwt.xml`](data/bwt.xml) + [`data/bwt-all.xml`](data/bwt-all.xml) | Same-origin mirrors on Pages (fast backup) |
| **3** | Public CORS proxies | Last resort only (Brownsville homepage) |

```text
Browser  →  Cloudflare Worker  →  bwt.cbp.gov RSS  (homepage)
         →  Cloudflare Worker /all → bwt.cbp.gov/xml/bwt.xml  (all-ports)
   │
   └────→  GitHub Pages data/bwt.xml + data/bwt-all.xml  (Actions backup)
```

### One-time: deploy the Worker (recommended)

Full steps: **[worker/README.md](worker/README.md)**

```bash
cd worker
npm install
npx wrangler login
npx wrangler deploy --var CBP_API_FALLBACK:1
```

Then set the printed `*.workers.dev` URL in `index.html`:

```js
const FEED_PROXY_URL = "https://brownsville-bwt.YOUR_SUBDOMAIN.workers.dev";
```

Commit & push. After deploy, **Refresh times** should show **Live · CBP proxy**.

### GitHub Actions backup

Workflow **Update CBP wait times**:

- Fetches Brownsville RSS and the national all-ports XML at **:10, :25, and :40** (about every 15 minutes, inside a ~20 minute window) plus **Run workflow**
- Commits `data/bwt.xml` to `main` **only when the feed changes**
- On every run, bakes the four bridges' wait times and an updated timestamp into the Pages HTML artifact so search engines can read the numbers without JavaScript. That generated HTML is **not** committed
- The open page still refreshes from the Cloudflare Worker and replaces the baked text
- Manual: **Actions → Update CBP wait times → Run workflow**

This keeps `data/bwt.xml` (homepage) and `data/bwt-all.xml` (all-ports) usable if the Worker is down or not configured yet.

The late CBP report alert is documented in [cloudflare/README.md](cloudflare/README.md). It uses `scripts/send_alert_email.py` and the GitHub Gmail SMTP secrets.

## Local use

```bash
cd brownsville-wait-times
python3 -m http.server 8080
# http://localhost:8080
```

## Source

Official data: [bwt.cbp.gov](https://bwt.cbp.gov)

Raw RSS (Brownsville ports):  
https://bwt.cbp.gov/api/bwtRss/HTML/44,43/42,45,44,43/42,45,43

National land-border XML (all-ports):  
https://bwt.cbp.gov/xml/bwt.xml

This project is an independent public-data viewer and is **not** affiliated with CBP or DHS.
