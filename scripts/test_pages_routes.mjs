// Regression: _routes.json must not bypass Pages Functions for dynamic content.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onRequest } from "../functions/_middleware.js";
import { BRIDGE_PAGE_IDS, buildFields } from "../cloudflare/shared/bake.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const routes = JSON.parse(read("_routes.json"));
globalThis.fetch = async () => { throw new Error("Network calls are disabled in this test"); };

assert.equal(routes.version, 1);
assert.ok(routes.include.length > 0);
assert.ok(routes.include.length + routes.exclude.length <= 100);
for (const rule of [...routes.include, ...routes.exclude]) {
  assert.ok(rule.startsWith("/") && rule.length <= 100, rule);
}
function matches(rule, pathname) {
  const parts = rule.split("*");
  if (parts.length === 1) return rule === pathname;
  return parts.length === 2 && parts[1] === "" && pathname.startsWith(parts[0]);
}
function runs(pathname) {
  return routes.include.some((r) => matches(r, pathname)) &&
    !routes.exclude.some((r) => matches(r, pathname));
}

const home = read("index.html");
const values = {
  fields: JSON.stringify(buildFields(read("data/bwt.xml"), Date.UTC(2026, 11, 6))),
  "bwt.xml": read("data/bwt.xml"),
  "bwt-live.json": "{}",
  "bwt-all.xml": "<ports/>",
  "last-fetch": "2026-12-06T00:00:00Z",
};
const env = {
  BWT_KV: { async get(key) { return values[key] ?? null; } },
  BRIDGE_PAGES_LIVE: "1",
  REDIRECT_DUPLICATE_HOSTS: "1",
};
async function call(origin, pathname) {
  return onRequest({
    request: new Request(origin + pathname),
    env,
    next: async () => new Response(home, { headers: { "Content-Type": "text/html" } }),
  });
}

// Discover current paths from the middleware too, so newly added routes need coverage.
const middleware = read("functions/_middleware.js");
const literalPaths = [...middleware.matchAll(/["'](\/[^"']*)["']\s*(?::|\))/g)].map((m) => m[1]);
const pages = ["/", ...Object.keys(BRIDGE_PAGE_IDS), "/all-ports/", "/privacy/"];
const candidates = new Set([
  ...pages, ...literalPaths,
  "/data/bwt.xml", "/data/bwt-live.json", "/data/bwt-all.xml", "/data/last-fetch.txt",
]);
for (const p of candidates) {
  const res = await call("https://brownsvillewaittimes.com", p);
  if (res.headers.get("x-bwt-source") === "kv") {
    assert.ok(runs(p), p + " is handled by the Pages Function but missing from _routes.json");
  }
}
for (const p of ["/", ...Object.keys(BRIDGE_PAGE_IDS), "/data/bwt.xml", "/data/bwt-live.json",
  "/data/bwt-all.xml", "/data/last-fetch.txt"]) {
  assert.ok(runs(p), p);
  const res = await call("https://brownsvillewaittimes.com", p);
  if (!Object.hasOwn(BRIDGE_PAGE_IDS, p)) assert.equal(res.headers.get("x-bwt-source"), "kv", p);
}

// Duplicate-host redirects remain active for the site's pages.
for (const p of pages) {
  assert.ok(runs(p), p);
  for (const origin of ["https://www.brownsvillewaittimes.com", "https://brownsville-wait-times.pages.dev"]) {
    const res = await call(origin, p);
    assert.equal(res.status, 301, origin + p);
    assert.equal(res.headers.get("location"), "https://brownsvillewaittimes.com" + p);
  }
}

// Static assets must bypass Functions to reduce billed invocations.
for (const p of ["/home.js", "/home.css", "/sw.js", "/icons/favicon.ico", "/images/example.jpg",
  "/vendor/leaflet/leaflet.js", "/robots.txt", "/sitemap.xml"]) {
  assert.equal(runs(p), false, p + " should be a static asset");
}

assert.ok(read("scripts/stage-site.sh").split(/\r?\n/).includes("cp _routes.json _site/_routes.json"),
  "_routes.json must be copied to the root of the deployed _site directory");
console.log("pages routes: OK");
