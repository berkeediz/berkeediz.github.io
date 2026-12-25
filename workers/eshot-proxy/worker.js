const ALLOWED_ORIGINS = [
  "https://berkeediz.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
  "http://localhost:4200",
  "http://127.0.0.1:4200"
];

// Uygulamanın kullandığı İzmir sınır kutusu
const BOUNDS = { latMin: 37.8, latMax: 39.5, lonMin: 26.2, lonMax: 28.5 };
const MAX_ROUTE_POINTS = 12;
const UPSTREAM_TIMEOUT_MS = 7000;

// IP (/64 IPv6) başına dakikalık istek sınırları
const LIMITS = { tile: 400, route: 40, bus: 60 };
const MAX_ACTIVE_WINDOW_KEYS = 10000;

// Cloudflare Rate Limiting binding'lerine ek olarak izole içi yedek pencere sayacı.
// Yalnızca süresi dolmuş pencereler silinir; aktif pencere sayaçları sıfırlanmaz.
const fallbackHits = new Map();
let lastPrunedWindow = 0;

function normalizeClientIp(rawIp) {
  const ip = String(rawIp || "unknown").trim().toLowerCase();
  if (!ip.includes(":")) return ip;
  const zoneIdx = ip.indexOf("%");
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const halves = clean.split("::");
  if (halves.length > 2) return clean;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = Math.max(0, 8 - (left.length + right.length));
  const full = [...left, ...Array(missing).fill("0"), ...right].slice(0, 4);
  return full.map((h) => h.padStart(4, "0")).join(":");
}

function pruneExpiredHits(windowId) {
  if (lastPrunedWindow === windowId) return;
  lastPrunedWindow = windowId;
  for (const [k, v] of fallbackHits.entries()) {
    if (v.windowId !== windowId) fallbackHits.delete(k);
  }
}

function evictNoiseKey(windowId) {
  for (const [k, v] of fallbackHits.entries()) {
    if (v.windowId !== windowId || v.count <= 1) {
      fallbackHits.delete(k);
      return;
    }
  }
}

function overFallbackLimit(kind, normIp) {
  const windowId = Math.floor(Date.now() / 60000);
  pruneExpiredHits(windowId);
  const key = `${kind}:${normIp}`;
  const rec = fallbackHits.get(key);
  if (!rec || rec.windowId !== windowId) {
    if (fallbackHits.size >= MAX_ACTIVE_WINDOW_KEYS) evictNoiseKey(windowId);
    fallbackHits.set(key, { windowId, count: 1 });
    return false;
  }
  rec.count++;
  return rec.count > LIMITS[kind];
}

async function isLimited(env, kind, rawIp) {
  const normIp = normalizeClientIp(rawIp);
  const binding = env?.[`${kind.toUpperCase()}_LIMITER`];
  if (binding && typeof binding.limit === "function") {
    try {
      const { success } = await binding.limit({ key: normIp });
      if (!success) return true;
    } catch (err) {
      console.error(JSON.stringify({
        message: "rate_limiter_binding_error",
        kind,
        error: err instanceof Error ? err.message : String(err)
      }));
    }
  }
  return overFallbackLimit(kind, normIp);
}

function isAllowedOrigin(origin) {
  return Boolean(origin && ALLOWED_ORIGINS.includes(origin));
}

function isAllowedReferer(referer) {
  return Boolean(referer) && ALLOWED_ORIGINS.some((o) => referer === o || referer.startsWith(o + "/"));
}

function parseRoute(value) {
  const parts = value.split(":");
  if (parts.length < 2 || parts.length > MAX_ROUTE_POINTS) return null;
  const out = [];
  for (const part of parts) {
    if (!/^\d{2}\.\d{1,6},\d{2}\.\d{1,6}$/.test(part)) return null;
    const [lat, lon] = part.split(",").map(Number);
    if (lat < BOUNDS.latMin || lat > BOUNDS.latMax || lon < BOUNDS.lonMin || lon > BOUNDS.lonMax) return null;
    out.push(part);
  }
  return out.join(":");
}

function tileInBounds(z, x, y) {
  const n = 2 ** z;
  const lon = (i) => (i / n) * 360 - 180;
  const lat = (j) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * j) / n))) * 180) / Math.PI;
  return lon(x + 1) >= BOUNDS.lonMin && lon(x) <= BOUNDS.lonMax &&
         lat(y) >= BOUNDS.latMin && lat(y + 1) <= BOUNDS.latMax;
}

function isTimeoutError(err) {
  return Boolean(err && (err.name === "TimeoutError" || err.name === "AbortError"));
}

function isHtmlPayload(res) {
  const ct = (res.headers.get("Content-Type") || "").toLowerCase();
  return ct.includes("text/html");
}

function logUpstreamError(service, endpoint, err) {
  console.error(JSON.stringify({
    message: "upstream_request_failed",
    service,
    endpoint,
    timeout: isTimeoutError(err),
    error: err instanceof Error ? err.message : String(err)
  }));
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const referer = request.headers.get("Referer") || "";
    const allowedOrigin = isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0];

    const baseCorsHeaders = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Vary": "Origin"
    };
    const jsonHeaders = {
      ...baseCorsHeaders,
      "Content-Type": "application/json; charset=utf-8"
    };
    const jsonResponse = (body, status, extra = {}) =>
      new Response(JSON.stringify(body), { status, headers: { ...jsonHeaders, ...extra } });

    try {
      if (request.method === "OPTIONS") {
        if (origin && !isAllowedOrigin(origin)) {
          return new Response("Forbidden", {
            status: 403,
            headers: { "Vary": "Origin", "Cache-Control": "no-store" }
          });
        }
        return new Response(null, {
          status: 204,
          headers: {
            ...baseCorsHeaders,
            "Access-Control-Allow-Methods": "GET, OPTIONS",
            "Access-Control-Allow-Headers": "Accept, Content-Type",
            "Access-Control-Max-Age": "86400"
          }
        });
      }

      if (request.method !== "GET") {
        return jsonResponse({ HataVarMi: true, HataMesaj: "Gecersiz istek" }, 405, { "Cache-Control": "no-store" });
      }

      const allowed = origin ? isAllowedOrigin(origin) : isAllowedReferer(referer);
      if (!allowed) {
        return jsonResponse({ HataVarMi: true, HataMesaj: "Yetkisiz kaynak" }, 403, { "Cache-Control": "no-store" });
      }

      const url = new URL(request.url);
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const tooMany = () =>
        jsonResponse(
          { enabled: false, HataVarMi: true, HataMesaj: "Cok fazla istek" },
          429,
          { "Retry-After": "60", "Cache-Control": "no-store" }
        );

      // 0) İNCE & RETİNA CANLI TRAFİK KAROLARI
      const tileMatch = url.pathname.match(/^\/traffic\/(\d{1,2})\/(\d+)\/(\d+)\.png$/);
      if (tileMatch) {
        const [z, x, y] = tileMatch.slice(1).map(Number);
        const tileCacheHeaders = { ...baseCorsHeaders, "Cache-Control": "public, max-age=120" };
        const tileErrHeaders = { ...baseCorsHeaders, "Cache-Control": "no-store" };

        if (z < 10 || z > 19 || !tileInBounds(z, x, y)) {
          return new Response(null, { status: 204, headers: tileCacheHeaders });
        }
        if (await isLimited(env, "tile", ip)) return tooMany();
        if (!env?.TOMTOM_API_KEY) {
          return new Response(null, { status: 503, headers: tileErrHeaders });
        }

        const style = url.searchParams.get("mode") === "all" ? "relative" : "relative-delay";
        const ttTileUrl =
          `https://api.tomtom.com/traffic/map/4/tile/flow/${style}/${z}/${x}/${y}.png` +
          `?tileSize=512&thickness=4&key=${env.TOMTOM_API_KEY}`;

        let res;
        try {
          res = await fetch(ttTileUrl, {
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
            cf: { cacheTtlByStatus: { "200-299": 120, "400-599": 0 } }
          });
        } catch (err) {
          logUpstreamError("tomtom", "traffic_tile", err);
          return new Response(null, { status: isTimeoutError(err) ? 504 : 502, headers: tileErrHeaders });
        }

        if (res.status === 204) {
          return new Response(null, { status: 204, headers: tileCacheHeaders });
        }
        if (!res.ok) {
          return new Response(null, { status: 502, headers: tileErrHeaders });
        }
        return new Response(res.body, {
          status: res.status,
          headers: { ...tileCacheHeaders, "Content-Type": res.headers.get("Content-Type") || "image/png" }
        });
      }

      // 1) CANLI TRAFİK ROTASI + TIKANIKLIK KESİTLERİ
      const routeRaw = url.searchParams.get("route");
      if (routeRaw !== null) {
        const routePts = parseRoute(routeRaw);
        if (!routePts) {
          return jsonResponse({ enabled: false, reason: "Gecersiz koordinat" }, 400, { "Cache-Control": "no-store" });
        }
        if (await isLimited(env, "route", ip)) return tooMany();
        if (!env?.TOMTOM_API_KEY) {
          return jsonResponse({ enabled: false }, 200, { "Cache-Control": "no-store" });
        }

        const fetchTomTom = (mode) => {
          const ttUrl =
            `https://api.tomtom.com/routing/1/calculateRoute/${routePts}/json` +
            `?traffic=true&travelMode=${mode}&computeTravelTimeFor=all&sectionType=traffic&routeType=fastest&key=${env.TOMTOM_API_KEY}`;
          return fetch(ttUrl, {
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
            cf: { cacheTtlByStatus: { "200-299": 45, "400-599": 0 } }
          });
        };

        let usedMode = "bus";
        let res;
        try {
          res = await fetchTomTom("bus");
          // Yalnızca otobüs modunun desteklenmediği HTTP 400 yanıtında binek araç yedeklemesi yap;
          // yetki, kota veya 5xx hatalarında ikinci istek atma.
          if (res.status === 400) {
            usedMode = "car";
            res = await fetchTomTom("car");
          }
        } catch (err) {
          logUpstreamError("tomtom", "calculate_route", err);
          return jsonResponse({ enabled: false }, 200, { "Cache-Control": "no-store" });
        }

        if (!res.ok) {
          return jsonResponse({ enabled: false, status: res.status }, 200, { "Cache-Control": "no-store" });
        }

        let data;
        try {
          data = await res.json();
        } catch (err) {
          logUpstreamError("tomtom", "calculate_route_json", err);
          return jsonResponse({ enabled: false }, 200, { "Cache-Control": "no-store" });
        }

        const routeObj = data?.routes?.[0];
        const s = routeObj?.summary;

        const allPts = [];
        for (const leg of routeObj?.legs || []) {
          for (const p of leg.points || []) {
            allPts.push([Number(p.latitude.toFixed(5)), Number(p.longitude.toFixed(5))]);
          }
        }

        const trafficSegments = [];
        for (const sec of routeObj?.sections || []) {
          if (sec.sectionType === "TRAFFIC" && sec.startPointIndex != null && sec.endPointIndex != null) {
            const start = Math.max(0, sec.startPointIndex);
            const end = Math.min(allPts.length - 1, sec.endPointIndex);
            if (end > start) {
              const slice = allPts.slice(start, end + 1);
              const step = slice.length > 45 ? Math.ceil(slice.length / 45) : 1;
              trafficSegments.push({
                level: sec.magnitudeOfDelay || 2,
                delaySec: sec.delayInSeconds || 0,
                coords: slice.filter((_, i) => i % step === 0 || i === slice.length - 1)
              });
            }
          }
        }

        return jsonResponse(
          {
            enabled: Boolean(s),
            vehicleMode: usedMode,
            travelTimeSec: s?.travelTimeInSeconds ?? null,
            noTrafficSec: s?.noTrafficTravelTimeInSeconds ?? null,
            historicSec: s?.historicTrafficTravelTimeInSeconds ?? null,
            trafficDelaySec: s?.trafficDelayInSeconds ?? 0,
            lengthM: s?.lengthInMeters ?? null,
            trafficSegments
          },
          200,
          { "Cache-Control": s ? "public, max-age=45" : "no-store" }
        );
      }

      // Belediye servisine giden yükü azaltmak için başarılı yanıtlar Cloudflare'de kısa süre tutulur;
      // belediye API'si geçici 429/5xx döndürdüğünde son 35 sn'lik taze yedek veya tek seferlik kısa bekleme ile kurtarılır.
      const fetchIzmir = (path, ttl) =>
        fetch(`https://openapi.izmir.bel.tr/api/iztek/${path}`, {
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
            "Accept": "application/json"
          },
          cf: { cacheTtlByStatus: { "200-299": ttl, "400-599": 0 } }
        });

      const serveIzmirEndpoint = async (endpointName, path, ttl, emptyPayload) => {
        const backupKey = `https://eshot-cache.internal/${path}`;
        const cache = typeof caches !== "undefined" ? caches.default : null;

        const readBackup = async () => {
          if (!cache) return null;
          try {
            const hit = await cache.match(backupKey);
            if (!hit) return null;
            return new Response(hit.body, {
              status: 200,
              headers: {
                ...jsonHeaders,
                "Cache-Control": "public, max-age=3",
                "X-Cache-Fallback": "stale-on-error"
              }
            });
          } catch {
            return null;
          }
        };

        const writeBackup = (bodyStream) => {
          if (!cache) return;
          const backupRes = new Response(bodyStream, {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "public, max-age=35"
            }
          });
          const p = cache.put(backupKey, backupRes).catch(() => {});
          if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
        };

        let res;
        try {
          res = await fetchIzmir(path, ttl);
          if (res.status === 429) {
            const cached = await readBackup();
            if (cached) return cached;
            await new Promise((r) => setTimeout(r, 850));
            res = await fetchIzmir(path, ttl);
          }
        } catch (err) {
          logUpstreamError("izmir_bb", endpointName, err);
          const cached = await readBackup();
          if (cached) return cached;
          return jsonResponse(
            { HataVarMi: true, HataMesaj: isTimeoutError(err) ? "Servis zaman asimi" : "Servis hatasi" },
            isTimeoutError(err) ? 504 : 502,
            { "Cache-Control": "no-store" }
          );
        }

        if (res.status === 204) {
          const payloadStr = JSON.stringify(emptyPayload);
          writeBackup(payloadStr);
          return new Response(payloadStr, {
            status: 200,
            headers: { ...jsonHeaders, "Cache-Control": `public, max-age=${ttl}` }
          });
        }

        if (!res.ok || isHtmlPayload(res)) {
          const cached = await readBackup();
          if (cached) return cached;
          if (res.status === 429) {
            return jsonResponse(
              { HataVarMi: true, HataMesaj: "Belediye servisi yogun, yeniden deneniyor" },
              429,
              { "Retry-After": "5", "Cache-Control": "no-store" }
            );
          }
          return jsonResponse({ HataVarMi: true, HataMesaj: "Servis hatasi" }, 502, { "Cache-Control": "no-store" });
        }

        if (cache && res.body) {
          const [clientStream, cacheStream] = res.body.tee();
          writeBackup(cacheStream);
          return new Response(clientStream, {
            status: 200,
            headers: { ...jsonHeaders, "Cache-Control": `public, max-age=${ttl}` }
          });
        }

        return new Response(res.body, {
          status: 200,
          headers: { ...jsonHeaders, "Cache-Control": `public, max-age=${ttl}` }
        });
      };

      // 2) DURAĞA YAKLAŞAN OTOBÜSLER
      const durak = url.searchParams.get("durak");
      if (durak !== null) {
        if (!/^\d{5}$/.test(durak)) {
          return jsonResponse({ HataVarMi: true, HataMesaj: "Gecersiz durak" }, 400, { "Cache-Control": "no-store" });
        }
        if (await isLimited(env, "bus", ip)) return tooMany();
        return serveIzmirEndpoint("duragayaklasanotobusler", `duragayaklasanotobusler/${durak}`, 10, []);
      }

      // 3) CANLI ESHOT KONUMLARI
      const hat = url.searchParams.get("hat");
      if (!hat || !/^[0-9A-Za-z-]{1,8}$/.test(hat)) {
        return jsonResponse({ HataVarMi: true, HataMesaj: "Gecersiz hat" }, 400, { "Cache-Control": "no-store" });
      }
      if (await isLimited(env, "bus", ip)) return tooMany();
      return serveIzmirEndpoint("hatotobuskonumlari", `hatotobuskonumlari/${hat}`, 8, { HatOtobusKonumlari: [] });
    } catch (err) {
      console.error(JSON.stringify({
        message: "unhandled_worker_error",
        error: err instanceof Error ? err.message : String(err)
      }));
      return jsonResponse({ HataVarMi: true, HataMesaj: "Sunucu hatasi" }, 500, { "Cache-Control": "no-store" });
    }
  }
};
