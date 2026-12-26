const SHELL_CACHE = "eshot-shell-v7";
const DATA_CACHE = "eshot-data-v2";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.json",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-maskable-512.png",
  "./vendor/leaflet.css",
  "./vendor/leaflet.js",
  "./p0-core.js",
  "./eta-engine.js",
  "./app.js"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  const valid = new Set([SHELL_CACHE, DATA_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => !valid.has(k)).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  // Canlı GPS, TomTom trafik API ve harici harita karoları Service Worker'da tutulmaz.
  if (url.origin !== self.location.origin) return;

  // Statik hat ve durak JSON dosyaları: stale-while-revalidate
  if (url.pathname.includes("/eshot/data/")) {
    event.respondWith(
      caches.open(DATA_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        const networkPromise = fetch(request)
          .then((res) => {
            if (res && res.ok) cache.put(request, res.clone());
            return res;
          })
          .catch(() => null);
        return cached || (await networkPromise) || Response.error();
      })
    );
    return;
  }

  // Gezinme (HTML sayfa açılışı, ?hat=... sorguları dahil): network-first, çevrimdışında index.html
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put("./index.html", copy));
          }
          return res;
        })
        .catch(async () => {
          const exact = await caches.match(request, { ignoreSearch: true });
          return exact || (await caches.match("./index.html")) || Response.error();
        })
    );
    return;
  }

  // Uygulama kabuğu varlıkları (Leaflet JS/CSS, uygulama modülleri, ikonlar):
  // Önbellek destekli ağ veya anında önbellek düşüşü; HTML asla JS/görsel yerine dönmez.
  event.respondWith(
    fetch(request)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
        }
        return res;
      })
      .catch(async () => {
        const hit = await caches.match(request, { ignoreSearch: true });
        return hit || Response.error();
      })
  );
});
