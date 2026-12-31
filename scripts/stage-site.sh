#!/usr/bin/env bash
# Copy the static GitHub Pages tree into _site/ (used by both deploy workflows).
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p _site/data _site/icons
cp index.html home.css _headers README.md manifest.webmanifest sw.js geo-opt-in.js nearest-port.js home.js amenities.css amenities.js sitemap.xml robots.txt llms.txt 404.html all-ports.js port-meta.js all-ports.css _site/
# Fill crawler-visible wait times from the feed just copied into the artifact.
# Source index.html on main keeps placeholders; this does not create a commit.
if [[ -f data/bwt.xml ]]; then
  python3 scripts/bake_static_waits.py _site/index.html data/bwt.xml
fi
cp -R gateway bm veterans los-indios all-ports privacy _site/
cp _routes.json _site/_routes.json

cp icons/icon-192.png icons/icon-512.png icons/apple-touch-icon.png icons/favicon-32.png icons/favicon.ico icons/favicon.svg _site/icons/
# Root copies so crawlers and browsers that request /favicon.ico and
# /apple-touch-icon.png without reading HTML do not 404.
cp icons/favicon.ico icons/favicon.svg icons/favicon-32.png icons/apple-touch-icon.png _site/
cp icons/apple-touch-icon.png _site/apple-touch-icon-precomposed.png
cp data/bwt.xml _site/data/bwt.xml
if [[ -f data/bwt-all.xml ]]; then
  cp data/bwt-all.xml _site/data/bwt-all.xml
fi
if [[ -f data/last-fetch.txt ]]; then
  cp data/last-fetch.txt _site/data/last-fetch.txt
fi
# Amenity hero images (e.g. Starbase photo)
if [[ -d images ]]; then
  mkdir -p _site/images
  cp -R images/. _site/images/
fi
# Same-origin Leaflet for Crowd source map (CSP blocks CDNs)
if [[ -d vendor ]]; then
  mkdir -p _site/vendor
  cp -R vendor/. _site/vendor/
fi
# Google Search Console HTML verification files (must be at site root)
shopt -s nullglob
for f in google*.html; do
  cp "$f" _site/
done
shopt -u nullglob
touch _site/.nojekyll
