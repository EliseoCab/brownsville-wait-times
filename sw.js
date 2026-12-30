const CACHE = "bwt-shell-v103";
const PRECACHE = [
  "./",
  "./index.html",
  "./home.css?v=8",
  "./geo-opt-in.js?v=1",
  "./nearest-port.js?v=1",
  "./home.js?v=11",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  "./icons/favicon-32.png",
  "./icons/favicon.ico",
  "./icons/favicon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  // Wait-time feeds stay network-only while online so a resume refresh is not
  // served a cached copy. Cross-origin CBP/Worker fetches are not intercepted.
  if (
    url.pathname.endsWith("/data/bwt.xml") ||
    url.pathname.endsWith("/data/bwt-all.xml") ||
    url.searchParams.has("t")
  ) {
    event.respondWith(fetch(event.request).catch(() => caches.match(event.request)));
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => {
        const p = url.pathname;
        const scopePath = new URL(self.registration.scope).pathname.replace(/\/$/, "");
        const isShell =
          p === "/" ||
          p === "/index.html" ||
          p === scopePath ||
          p === scopePath + "/" ||
          p === scopePath + "/index.html";
        return caches.match(event.request).then((hit) => {
          if (hit) return hit;
          if (isShell) return caches.match("./index.html");
          // Do not serve homepage HTML for other assets (CSS, JS, sub-pages, etc.)
          return new Response("Not available offline", {
            status: 503,
            headers: { "Content-Type": "text/plain" }
          });
        });
      })
  );
});
