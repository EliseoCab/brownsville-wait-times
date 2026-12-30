# How brownsvillewaittimes.com is served (Cloudflare)

The live site runs on **Cloudflare Pages**, project `brownsville-wait-times`
(custom domains `brownsvillewaittimes.com` and `www`). GitHub Pages still
deploys too, but nothing points at it.

```
CBP feeds ──cron──> bwt-updater Worker ──writes──> KV "bwt-data" (binding BWT_KV)
                                                        │
visitor ──> Cloudflare Pages ──> functions/_middleware.js ┘
                 │  /                    static index.html + six <!--bwt:…--> markers filled from KV "fields"
                 │  /data/bwt.xml        KV "bwt.xml"
                 │  /data/bwt-all.xml    KV "bwt-all.xml"
                 │  /data/last-fetch.txt KV "last-fetch"
                 └─ everything else      static files from _site (headers from _headers)
```

If KV is empty or fails, every path falls back to the static copy staged at deploy time.

| Piece | Where | Deployed by |
| --- | --- | --- |
| Pages Function | `functions/_middleware.js` | `.github/workflows/deploy-cloudflare.yml` on every push to main |
| Shared baker | `cloudflare/shared/bake.js` (JS port of `scripts/bake_static_waits.py`) | bundled into both |
| Static site | `_site/` from `scripts/stage-site.sh` (+ `_headers`) | same workflow |
| Updater Worker | `cloudflare/updater/` | by hand only; see its `wrangler.toml` first |
| Late CBP report alert | `cloudflare/late-report/` | by hand only; cron at :15, does not write site KV |
| Live-wait proxy | `worker/` (`brownsville-bwt`) | separate, unchanged |

KV keys written by the updater: `bwt.xml`, `fields` (JSON of the six baked markers),
`bwt-all.xml`, `last-fetch`, `last-run` (JSON log of the latest cron run).

## History

On Nov 28 2026 the site moved from GitHub Pages to Cloudflare Pages by a hand-run
upload; the Function and updater were never committed, so later merges (#33, #34…)
never went live. In Dec 2026 the updater source was recovered from the deployed
Worker's source map, and the Function was rebuilt from the live site's behavior and
checked against it: same baked markers, same page outside them, same headers.

## Secrets (GitHub > Settings > Secrets and variables > Actions)

- `CLOUDFLARE_API_TOKEN`: token with **Account · Cloudflare Pages · Edit** only.
- `CLOUDFLARE_ACCOUNT_ID`: the account ID from the Cloudflare dashboard.

Without them the workflow runs the tests and skips the deploy with a warning.

## Late CBP report alert

`cloudflare/late-report/` is a separate cron Worker (`bwt-late-report`). At
minute 15 it `workflow_dispatch`es `.github/workflows/check-cbp-late-report.yml`.
That Action reads CBP's raw Brownsville RSS and, when
`LATE_REPORT_ALERT_ENABLED` is true, emails the addresses in
the repository secret `LATE_REPORT_ALERT_TO` (comma-separated).
When that secret is blank, the alert goes to the testing Gmail address.
CBP addresses in that list are kept. The public Actions log prints only
the recipient count, never the addresses.

The alert stays on through the 90th day after
`LATE_REPORT_ALERT_RENEWED_ON` (`YYYY-MM-DD`, America/Chicago). If that
variable is blank, malformed, or in the future, the Action uses
`2026-12-29`, so the last active day is `2027-03-29`. After the last
active day, no late-report email is sent. Renewal reminders go only to
`eliseocab@gmail.com` 14 days before the end, 3 days before, and once
after it has ended. To keep the alert on, set
`LATE_REPORT_ALERT_RENEWED_ON` to today's date.

This Worker does not write `bwt-data` and does not change `bwt-updater`.
It is not deployed by CI. After merge, deploy it by hand, set
`GITHUB_DISPATCH_TOKEN` on the Worker, keep the GitHub Gmail SMTP secrets,
and turn the repo variable `LATE_REPORT_ALERT_ENABLED` on only when ready
to send. Store the recipient list in the repository secret
`LATE_REPORT_ALERT_TO`. Set `LATE_REPORT_ALERT_RENEWED_ON` when renewing
the 90-day window.

## Tests

`node scripts/test_pages_function.mjs` (fake KV and assets; no network, no clock).
