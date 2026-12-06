// Cloudflare Pages Function for brownsvillewaittimes.com (project brownsville-wait-times).
//
// Rebuilt Dec 2026 from the live site's behavior; the original Nov 28 copy was
// deployed by hand and never committed. The bwt-updater Worker
// (cloudflare/updater) refreshes CBP data in the BWT_KV namespace ("bwt-data");
// this Function serves that fresh data:
//   /data/bwt.xml, /data/bwt-all.xml, /data/last-fetch.txt -> straight from KV
//   /  -> the static index.html with the six <!--bwt:...--> markers filled
//         from the KV "fields" JSON (same baker as scripts/bake_static_waits.py)
// Anything else, or any KV miss/error, falls through to the static files.
import { applyFields } from "../cloudflare/shared/bake.js";

const KV_FILES = {
  "/data/bwt.xml": ["bwt.xml", "application/xml; charset=utf-8"],
  "/data/bwt-all.xml": ["bwt-all.xml", "application/xml; charset=utf-8"],
  "/data/last-fetch.txt": ["last-fetch", "text/plain; charset=utf-8"],
};
const KV_CACHE = "public, max-age=60";

export async function onRequest(context) {
  const { request, env, next } = context;
  const kv = env.BWT_KV;
  if (!kv || (request.method !== "GET" && request.method !== "HEAD")) return next();

  const { pathname } = new URL(request.url);
  const file = KV_FILES[pathname];
  if (file) return serveKvFile(request, kv, file, next);
  if (pathname === "/") return serveHome(kv, next);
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
