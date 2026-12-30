// Cloudflare Pages Function for brownsvillewaittimes.com (project brownsville-wait-times).
//
// Rebuilt Dec 2026 from the live site's behavior; the original Nov 28 copy was
// deployed by hand and never committed. The bwt-updater Worker
// (cloudflare/updater) refreshes CBP data in the BWT_KV namespace ("bwt-data");
// this Function serves that fresh data:
//   /data/bwt.xml, /data/bwt-live.json, /data/bwt-all.xml, /data/last-fetch.txt -> straight from KV
//   /  -> the static index.html with the six <!--bwt:...--> markers filled
//         from the KV "fields" JSON (same baker as scripts/bake_static_waits.py)
// Anything else, or any KV miss/error, falls through to the static files.
import { applyFields, applyBridgeBlock, buildBridgeBlock, BRIDGE_PAGE_IDS } from "../cloudflare/shared/bake.js";

const KV_FILES = {
  "/data/bwt.xml": ["bwt.xml", "application/xml; charset=utf-8"],
  "/data/bwt-live.json": ["bwt-live.json", "application/json; charset=utf-8"],
  "/data/bwt-all.xml": ["bwt-all.xml", "application/xml; charset=utf-8"],
  "/data/last-fetch.txt": ["last-fetch", "text/plain; charset=utf-8"],
};
const KV_CACHE = "public, max-age=60";

// Duplicate hostnames that serve the same site; they 301 to the canonical origin.
// Includes the root pages.dev host and every per-deployment or branch alias
// (<hash>.brownsville-wait-times.pages.dev, <branch>.brownsville-wait-times.pages.dev).
const CANONICAL_ORIGIN = "https://brownsvillewaittimes.com";
const PAGES_DEV_HOST = "brownsville-wait-times.pages.dev";
const DUPLICATE_HOSTS = new Set(["www.brownsvillewaittimes.com", PAGES_DEV_HOST]);
function isDuplicateHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return DUPLICATE_HOSTS.has(host) || host.endsWith("." + PAGES_DEV_HOST);
}

export async function onRequest(context) {
  const { request, env, next } = context;
  if (request.method !== "GET" && request.method !== "HEAD") return next();

  const { hostname, pathname, search } = new URL(request.url);
  // Off by default (repo rule for risky changes): set REDIRECT_DUPLICATE_HOSTS=1 in the Pages project to turn on.
  if (env.REDIRECT_DUPLICATE_HOSTS === "1" && isDuplicateHost(hostname)) {
    return new Response(null, {
      status: 301,
      headers: { location: CANONICAL_ORIGIN + pathname + search, "cache-control": "public, max-age=3600" },
    });
  }

  const kv = env.BWT_KV;
  if (!kv) return next();

  const file = KV_FILES[pathname];
  if (file) return serveKvFile(request, kv, file, next);
  if (pathname === "/") return serveHome(kv, next);
  // Off by default: set BRIDGE_PAGES_LIVE=1 in the Pages project to bake live waits into the bridge pages.
  if (env.BRIDGE_PAGES_LIVE === "1" && BRIDGE_PAGE_IDS[pathname]) return serveBridge(kv, BRIDGE_PAGE_IDS[pathname], next);
  return next();
}

async function serveKvFile(request, kv, [key, type], next) {
  let body = null;
  try {
    body = await kv.get(key);
  } catch (_) {
    body = null;
  }
  if (body == null) return next();
  return new Response(request.method === "HEAD" ? null : body, {
    headers: { "content-type": type, "cache-control": KV_CACHE, "x-bwt-source": "kv" },
  });
}

async function serveHome(kv, next) {
  const res = await next();
  const type = res.headers.get("content-type") || "";
  if (res.status !== 200 || !type.includes("text/html")) return res;

  let fields = null;
  try {
    const raw = await kv.get("fields");
    fields = raw ? JSON.parse(raw) : null;
  } catch (_) {
    fields = null;
  }
  if (!fields) return res;

  const page = applyFields(await res.clone().text(), fields);
  if (page === null) return res; // a marker is missing: serve the static page untouched

  const headers = new Headers(res.headers);
  headers.set("cache-control", KV_CACHE);
  headers.set("x-bwt-source", "kv");
  headers.delete("etag");
  headers.delete("content-length");
  return new Response(page, { status: 200, headers });
}

// /bm/, /gateway/, /veterans/, /los-indios/: the static page with its <!--bwt:bridge--> block rebuilt from the
// raw CBP feed in KV. Missing/bad KV or a page without the marker serves the static page untouched.
async function serveBridge(kv, id, next) {
  const res = await next();
  const type = res.headers.get("content-type") || "";
  if (res.status !== 200 || !type.includes("text/html")) return res;

  let page = null;
  try {
    const xml = await kv.get("bwt.xml");
    if (!xml) return res;
    page = applyBridgeBlock(await res.clone().text(), buildBridgeBlock(xml, id, Date.now()));
  } catch (_) {
    return res;
  }
  if (page === null) return res;

  const headers = new Headers(res.headers);
  headers.set("cache-control", KV_CACHE);
  headers.set("x-bwt-source", "kv");
  headers.delete("etag");
  headers.delete("content-length");
  return new Response(page, { status: 200, headers });
}
