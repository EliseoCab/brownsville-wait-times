#!/usr/bin/env node
// Tests functions/_middleware.js (Cloudflare Pages Function) with a fake KV and
// fake static assets. No network, no clock: run with `node scripts/test_pages_function.mjs`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onRequest } from "../functions/_middleware.js";
import { buildFields, MARKERS } from "../cloudflare/shared/bake.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const XML = fs.readFileSync(path.join(ROOT, "data", "bwt.xml"), "utf8");
const FIELDS = buildFields(XML, Date.UTC(2026, 11, 6, 15, 0));

function kvStore(entries, { broken = false } = {}) {
  return {
    async get(key) {
      if (broken) throw new Error("KV down");
      return Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : null;
    },
  };
}

// Static assets the way Pages serves them (_headers applied).
function staticNext(url) {
  const p = new URL(url).pathname;
  const base = {
    "access-control-allow-origin": "*",
    "referrer-policy": "strict-origin-when-cross-origin",
    "x-content-type-options": "nosniff",
    "cache-control": "public, max-age=0, must-revalidate",
  };
  if (p === "/") return new Response(PAGE, { headers: { ...base, "content-type": "text/html; charset=utf-8", etag: 'W/"x"' } });
  if (p === "/data/bwt.xml") return new Response("STATIC-XML", { headers: { ...base, "content-type": "application/xml" } });
  if (p === "/bm/") return new Response("<p>bm</p>", { headers: { ...base, "content-type": "text/html; charset=utf-8" } });
  return new Response("not found", { status: 404, headers: { ...base, "cache-control": "no-store", "content-type": "text/html" } });
}

async function call(pathname, kv, method = "GET") {
  const url = "https://brownsvillewaittimes.com" + pathname;
  let nextCalls = 0;
  const res = await onRequest({
    request: new Request(url, { method }),
    env: kv === undefined ? {} : { BWT_KV: kv },
    next: async () => { nextCalls += 1; return staticNext(url); },
  });
  return { res, body: method === "HEAD" ? "" : await res.text(), nextCalls };
}

const FULL = {
  fields: JSON.stringify(FIELDS),
  "bwt.xml": "<rss>kv</rss>",
  "bwt-live.json": '{"bridges":{},"rss":"<rss>kv</rss>"}',
  "bwt-all.xml": "<border_wait_time>kv</border_wait_time>",
  "last-fetch": "2026-12-06T17:10:07Z",
};

// Data files come straight from KV, with the live site's headers.
for (const [p, key, type] of [
  ["/data/bwt.xml", "bwt.xml", "application/xml; charset=utf-8"],
  ["/data/bwt-live.json", "bwt-live.json", "application/json; charset=utf-8"],
  ["/data/bwt-all.xml", "bwt-all.xml", "application/xml; charset=utf-8"],
  ["/data/last-fetch.txt", "last-fetch", "text/plain; charset=utf-8"],
]) {
  const { res, body, nextCalls } = await call(p, kvStore(FULL));
  assert.equal(res.status, 200, p);
  assert.equal(body, FULL[key], p);
  assert.equal(res.headers.get("content-type"), type, p);
  assert.equal(res.headers.get("cache-control"), "public, max-age=60", p);
  assert.equal(res.headers.get("x-bwt-source"), "kv", p);
  assert.equal(nextCalls, 0, p);
}

// HEAD on a data file: headers, no body.
{
  const { res, body } = await call("/data/bwt.xml", kvStore(FULL), "HEAD");
  assert.equal(res.headers.get("x-bwt-source"), "kv");
  assert.equal(body, "");
}

// Regression: before the updater first writes bwt-live.json, the route must 404 so the homepage uses its other feeds.
{
  const { res, nextCalls } = await call("/data/bwt-live.json", kvStore({}));
  assert.equal(res.status, 404);
  assert.equal(nextCalls, 1);
}

// Homepage: static page with every marker filled from KV "fields"; static headers kept.
{
  const { res, body } = await call("/", kvStore(FULL));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-bwt-source"), "kv");
  assert.equal(res.headers.get("cache-control"), "public, max-age=60");
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("etag"), null, "etag of the static file must not survive a rewritten body");
  for (const name of MARKERS) {
    assert.ok(body.includes(`<!--bwt:${name}-->${FIELDS[name]}<!--/bwt:${name}-->`), `marker ${name} filled`);
  }
  // Outside the markers the page is untouched.
  const strip = (s) => MARKERS.reduce((acc, n) => acc.replace(new RegExp(`<!--bwt:${n}-->[\\s\\S]*?<!--/bwt:${n}-->`), ""), s);
  assert.equal(strip(body), strip(PAGE));
}

// KV misses, bad JSON, KV errors and a missing binding all fall back to the static files.
for (const [label, kv] of [
  ["empty KV", kvStore({})],
  ["bad fields JSON", kvStore({ fields: "{not json" })],
  ["KV throws", kvStore(FULL, { broken: true })],
  ["no binding", undefined],
]) {
  const home = await call("/", kv);
  assert.equal(home.res.status, 200, label);
  assert.equal(home.res.headers.get("x-bwt-source"), null, label);
  assert.equal(home.body, PAGE, label);
  const data = await call("/data/bwt.xml", kv);
  assert.equal(data.body, "STATIC-XML", label);
}

// A page without the markers is served untouched (no half-filled page).
{
  const fields = { ...FIELDS };
  const kv = kvStore({ fields: JSON.stringify(fields) });
  const res = await onRequest({
    request: new Request("https://brownsvillewaittimes.com/"),
    env: { BWT_KV: kv },
    next: async () => new Response("<html>no markers</html>", { headers: { "content-type": "text/html" } }),
  });
  assert.equal(await res.text(), "<html>no markers</html>");
  assert.equal(res.headers.get("x-bwt-source"), null);
}

// Everything else passes straight through: other pages, 404s, POST.
{
  const bm = await call("/bm/", kvStore(FULL));
  assert.equal(bm.body, "<p>bm</p>");
  assert.equal(bm.nextCalls, 1);
  const missing = await call("/nope", kvStore(FULL));
  assert.equal(missing.res.status, 404);
  assert.equal(missing.res.headers.get("cache-control"), "no-store");
  const post = await call("/data/bwt.xml", kvStore(FULL), "POST");
  assert.equal(post.body, "STATIC-XML");
}

// Duplicate hosts 301 to the canonical origin, keeping path and query; nothing else redirects.
{
  const redirect = async (url, kv = kvStore(FULL), method = "GET", flag = "1", flagSet = true) => {
    let nextCalls = 0;
    const res = await onRequest({
      request: new Request(url, { method }),
      env: { ...(kv === undefined ? {} : { BWT_KV: kv }), ...(flagSet ? { REDIRECT_DUPLICATE_HOSTS: flag } : {}) },
      next: async () => { nextCalls += 1; return new Response("static", { headers: { "content-type": "text/html" } }); },
    });
    return { res, nextCalls };
  };
  for (const [from, to] of [
    ["https://www.brownsvillewaittimes.com/", "https://brownsvillewaittimes.com/"],
    ["https://www.brownsvillewaittimes.com/bm/", "https://brownsvillewaittimes.com/bm/"],
    ["https://brownsville-wait-times.pages.dev/", "https://brownsvillewaittimes.com/"],
    ["https://brownsville-wait-times.pages.dev/gateway/?x=1", "https://brownsvillewaittimes.com/gateway/?x=1"],
    ["https://brownsville-wait-times.pages.dev/data/bwt.xml", "https://brownsvillewaittimes.com/data/bwt.xml"],
    ["https://abc123.brownsville-wait-times.pages.dev/", "https://brownsvillewaittimes.com/"],
    ["https://4afa3834.brownsville-wait-times.pages.dev/data/bwt.xml?x=1", "https://brownsvillewaittimes.com/data/bwt.xml?x=1"],
    ["https://main.brownsville-wait-times.pages.dev/bm/", "https://brownsvillewaittimes.com/bm/"],
    ["https://ABC123.brownsville-wait-times.pages.dev/gateway/", "https://brownsvillewaittimes.com/gateway/"],
  ]) {
    for (const method of ["GET", "HEAD"]) {
      const { res, nextCalls } = await redirect(from, undefined, method);
      assert.equal(res.status, 301, `${method} ${from}`);
      assert.equal(res.headers.get("location"), to, `${method} ${from}`);
      assert.equal(nextCalls, 0, from);
    }
  }
  // Redirects do not depend on the KV binding.
  const noKv = await redirect("https://www.brownsvillewaittimes.com/privacy/", undefined, "GET");
  assert.equal(noKv.res.status, 301);
  const noKv2 = await onRequest({
    request: new Request("https://www.brownsvillewaittimes.com/privacy/"),
    env: { REDIRECT_DUPLICATE_HOSTS: "1" },
    next: async () => new Response("static"),
  });
  assert.equal(noKv2.status, 301);
  // Flag off (unset or not "1"): no redirect at all.
  for (const flag of [undefined, "", "0", "true"]) {
    const { res, nextCalls } = await redirect("https://www.brownsvillewaittimes.com/", undefined, "GET", flag, flag !== undefined);
    assert.notEqual(res.status, 301, `flag ${flag}`);
    assert.equal(nextCalls > 0 || res.status === 200, true);
  }
  // The canonical host, look-alike hosts and non-GET requests are not redirected.
  for (const url of [
    "https://brownsvillewaittimes.com/",
    "https://brownsvillewaittimes.com/data/bwt.xml",
    "https://evil-www.brownsvillewaittimes.com/",
    "https://www.brownsvillewaittimes.com.example.com/",
    "https://evilbrownsville-wait-times.pages.dev/",
    "https://brownsville-wait-times.pages.dev.example.com/",
    "https://abc123.other-project.pages.dev/",
  ]) {
    const { res } = await redirect(url);
    assert.notEqual(res.status, 301, url);
  }
  const post = await redirect("https://www.brownsvillewaittimes.com/", undefined, "POST");
  assert.notEqual(post.res.status, 301);
  const postHash = await redirect("https://abc123.brownsville-wait-times.pages.dev/", undefined, "POST");
  assert.notEqual(postHash.res.status, 301);
  // Flag off: per-deployment pages.dev hosts are not redirected either.
  const hashOff = await redirect("https://abc123.brownsville-wait-times.pages.dev/", undefined, "GET", "0");
  assert.notEqual(hashOff.res.status, 301);
}

// The cron-only bwt-updater Worker has no public workers.dev route or preview URLs.
{
  const toml = fs.readFileSync(path.join(ROOT, "cloudflare", "updater", "wrangler.toml"), "utf8");
  const top = toml.split(/^\[/m)[0];
  assert.match(top, /^workers_dev\s*=\s*false\s*$/m);
  assert.match(top, /^preview_urls\s*=\s*false\s*$/m);
  assert.match(top, /^name\s*=\s*"bwt-updater"\s*$/m);
}

// _headers ships the security headers that static files get on the live site, and stage-site copies it.
{
  const headers = fs.readFileSync(path.join(ROOT, "_headers"), "utf8");
  for (const line of ["/*", "Access-Control-Allow-Origin: *", "Referrer-Policy: strict-origin-when-cross-origin", "X-Content-Type-Options: nosniff"]) {
    assert.ok(headers.includes(line), line);
  }
  const stage = fs.readFileSync(path.join(ROOT, "scripts", "stage-site.sh"), "utf8");
  assert.match(stage, /cp index\.html home\.css _headers /);
}

console.log("pages function: OK");
