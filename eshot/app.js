import { escapeHtml, createPollingCoordinator } from "./p0-core.js";
import {
  MODEL,
  haversineM,
  buildCumDist,
  projectOntoShape,
  computeStopDistances,
  sampleShapePointAt,
  computeShapeBearing,
  sliceShape,
  getPlannedHeadwayMin,
  getNextPlannedDeparture,
  parseCoord,
  matchesRouteDirection,
  isRetrogradeMotion,
  isPeakHour,
  computeBearing,
  estimateRunningSpeed,
  computeBusStopEta,
  estimateEtaFromStopsLeft,
  createEtaConsistencyTracker
} from "./eta-engine.js";

const L = window.L;

// ====== AYARLAR ======
const WORKER_BASE = "https://eshot-proxy.berkeediz-ksk.workers.dev";
const REFRESH_MS = 10000;
const STOP_REFRESH_MS = 15000;
const CLIENT_TIMEOUT_MS = 8000;
const IDLE_LIMIT_MS = 10 * 60 * 1000;
const MAX_OFF_ROUTE_M = 400;
const INVERT_API_YON = true;
const TRAFFIC_CACHE_MS = 45000;
const PACE_TTL_MS = 3 * 60 * 1000;
const ARRIVAL_TTL_MS = 60 * 1000;
const FAV_STORAGE_KEY = "eshot_fav_routes_v1";

// ====== HARİTA ======
const map = L.map("map", { zoomControl: false }).setView([38.435, 27.145], 12);
L.control.zoom({ position: "bottomright" }).addTo(map);

// CARTO anahtarı tarayıcıda görünür; CARTO panelinde site (Referer) kısıtlaması açık tutulmalı
const CARTO_KEY = "cb1_5ro8_1_836860022ade45c4dfaa5c10";
const cartoUrl = (style) => `https://{s}.basemaps.cartocdn.com/rastertiles/${style}/{z}/{x}/{y}{r}.png?key=${CARTO_KEY}`;
const cartoAttr = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, &copy; <a href="https://carto.com/attributions">CARTO</a> | Veri: İzmir BB & TomTom';

const labelPane = map.createPane("labels");
labelPane.style.zIndex = 300;
labelPane.style.pointerEvents = "none";

const cartoBase = L.layerGroup([
  L.tileLayer(cartoUrl("voyager_nolabels"), { maxZoom: 19, subdomains: "abcd", attribution: cartoAttr }),
  L.tileLayer(cartoUrl("voyager_only_labels"), { maxZoom: 19, subdomains: "abcd", pane: "labels" })
]).addTo(map);

const osmBase = L.tileLayer(
  "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  { maxZoom: 19, className: "osm-tile", attribution: "&copy; OpenStreetMap | Veri: İzmir BB & TomTom" }
);

let usingCarto = true;
const baseBtn = document.getElementById("baseToggle");
const baseLbl = document.getElementById("baseLbl");
baseBtn.addEventListener("click", () => {
  usingCarto = !usingCarto;
  if (usingCarto) {
    map.removeLayer(osmBase);
    cartoBase.addTo(map);
    baseLbl.textContent = "CARTO Harita";
  } else {
    map.removeLayer(cartoBase);
    osmBase.addTo(map);
    baseLbl.textContent = "OSM Harita";
  }
});

// ====== CANLI TRAFİK KATMANI (3 MOD: delay -> all -> off) ======
const trafficBucket = () => Math.floor(Date.now() / 120000);
let trafficMode = "delay";
let lastTrafficRefresh = Date.now();

function trafficUrl(mode) {
  return `${WORKER_BASE}/traffic/{z}/{x}/{y}.png?mode=${mode}&b=${trafficBucket()}`;
}

const trafficPane = map.createPane("traffic");
trafficPane.style.zIndex = 250;
trafficPane.style.mixBlendMode = "multiply";
trafficPane.style.pointerEvents = "none";

const trafficLayer = L.tileLayer(trafficUrl("delay"), {
  minZoom: 10,
  maxZoom: 19,
  opacity: 0.9,
  pane: "traffic"
}).addTo(map);

const trafficBtn = document.getElementById("trafficToggle");
const trafficLbl = document.getElementById("trafficLbl");
trafficBtn.addEventListener("click", () => {
  if (trafficMode === "delay") {
    trafficMode = "all";
    trafficLbl.textContent = "Tüm Trafik";
    trafficBtn.className = "tool-btn is-ok";
    trafficLayer.setUrl(trafficUrl("all"));
    if (!map.hasLayer(trafficLayer)) trafficLayer.addTo(map);
  } else if (trafficMode === "all") {
    trafficMode = "off";
    trafficLbl.textContent = "Trafik Kapalı";
    trafficBtn.className = "tool-btn";
    map.removeLayer(trafficLayer);
  } else {
    trafficMode = "delay";
    trafficLbl.textContent = "Yoğunluk";
    trafficBtn.className = "tool-btn is-warn";
    trafficLayer.setUrl(trafficUrl("delay"));
    trafficLayer.addTo(map);
  }
  lastTrafficRefresh = Date.now();
});

// ====== HARİTA KATMANLARI & KOORDİNATÖR ======
const routeLayer = L.layerGroup().addTo(map);
const approachLayer = L.layerGroup().addTo(map);
const stopLayer = L.layerGroup().addTo(map);
const selectedStopLayer = L.layerGroup().addTo(map);
const userLocLayer = L.layerGroup().addTo(map);
const busLayer = L.layerGroup().addTo(map);

const coordinator = createPollingCoordinator({ clientTimeoutMs: CLIENT_TIMEOUT_MS });
let activeViewSeq = 0;

// ====== DURUM ======
let routesIndex = [];
let stopRoutesMap = {};
let stopNames = {};
let currentRoute = null;
let stopView = null;
let currentDir = "0";
let shapeCumDist = [];
let stopDistList = [];
let selectedStopIdx = null;
let latestActiveBuses = [];
let userCoords = null;
let etaReqSeq = 0;
let pollSnapshotId = 0;

const busMemory = new Map();
const busMarkers = new Map();
const trafficCache = new Map();
const etaTracker = createEtaConsistencyTracker({ paceTtlMs: PACE_TTL_MS, arrivalTtlMs: ARRIVAL_TTL_MS });

const sidebar = document.getElementById("sidebar");
const sheetHandle = document.getElementById("sheetHandle");
const routePlaque = document.getElementById("routePlaque");
const searchInput = document.getElementById("routeSearch");
const clearSearch = document.getElementById("clearSearch");
const sugBox = document.getElementById("suggestions");
const favBtn = document.getElementById("favBtn");
const favStrip = document.getElementById("favStrip");
const locateBtn = document.getElementById("locateBtn");
const dirSection = document.getElementById("dirSection");
const dirSegment = document.getElementById("dirSegment");
const etaDrawer = document.getElementById("etaDrawer");
const etaClose = document.getElementById("etaClose");
const etaTitle = document.getElementById("etaTitle");
const etaSub = document.getElementById("etaSub");
const etaBody = document.getElementById("etaBody");
const panelBody = document.getElementById("panelBody");
const statusPill = document.getElementById("statusPill");
const statusText = document.getElementById("statusText");
const pulseDot = document.getElementById("pulseDot");
const idleBtn = document.getElementById("idleResume");

let idle = false;
let lastActivity = Date.now();
["pointerdown", "keydown", "wheel", "touchstart"].forEach((ev) =>
  window.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true, capture: true })
);

function clearIdle() {
  idle = false;
  lastActivity = Date.now();
  idleBtn.style.display = "none";
}

setInterval(() => {
  if (!document.hidden && !idle && trafficMode !== "off") {
    trafficLayer.setUrl(trafficUrl(trafficMode));
    lastTrafficRefresh = Date.now();
  }
}, 120000);

// ====== PAGE VISIBILITY API (Arka Planda Durdur, Dönünce Tazele) ======
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    coordinator.stopPoll();
    if (currentRoute || stopView) setStatus("Duraklatıldı", "idle");
  } else {
    if (idle) return;
    if (trafficMode !== "off" && Date.now() - lastTrafficRefresh > 120000) {
      trafficLayer.setUrl(trafficUrl(trafficMode));
      lastTrafficRefresh = Date.now();
    }
    if (currentRoute && coordinator.isCurrentView(activeViewSeq)) startPolling(activeViewSeq);
    else if (stopView && coordinator.isCurrentView(activeViewSeq)) startStopPolling(activeViewSeq);
  }
});

// ====== HAREKETSİZLİKTE DURAKLAT ======
setInterval(() => {
  if (idle || !coordinator.isPolling() || Date.now() - lastActivity < IDLE_LIMIT_MS) return;
  idle = true;
  coordinator.stopPoll();
  setStatus("Duraklatıldı", "idle");
  idleBtn.style.display = "block";
}, 15000);

idleBtn.addEventListener("click", () => {
  clearIdle();
  if (trafficMode !== "off") trafficLayer.setUrl(trafficUrl(trafficMode));
  if (currentRoute && coordinator.isCurrentView(activeViewSeq)) startPolling(activeViewSeq);
  else if (stopView && coordinator.isCurrentView(activeViewSeq)) startStopPolling(activeViewSeq);
});

function clearTransientVehicleState() {
  clearBusMarkers();
  busMemory.clear();
  trafficCache.clear();
  etaTracker.clear();
  latestActiveBuses = [];
}

function clearBusMarkers() {
  for (const entry of busMarkers.values()) {
    if (entry.animId) cancelAnimationFrame(entry.animId);
  }
  busMarkers.clear();
  busLayer.clearLayers();
}

let sheetState = 0;
sheetHandle.addEventListener("click", () => {
  sheetState = (sheetState + 1) % 3;
  sidebar.classList.toggle("sheet-max", sheetState === 1);
  sidebar.classList.toggle("sheet-min", sheetState === 2);
});

function setStatus(msg, mode = "idle") {
  statusText.textContent = msg;
  statusPill.className = mode === "err" ? "live-pill err" : "live-pill";
  pulseDot.className = mode === "live" ? "pulse-dot" : "pulse-dot idle";
}

// ====== FAVORİLER ======
function loadFavs() {
  try {
    const arr = JSON.parse(localStorage.getItem(FAV_STORAGE_KEY) || "[]");
    return Array.isArray(arr)
      ? arr.filter((f) => f && typeof f.no === "string" && /^[0-9A-Za-z-]{1,8}$/.test(f.no))
      : [];
  } catch {
    return [];
  }
}

function saveFavs(list) {
  try {
    localStorage.setItem(FAV_STORAGE_KEY, JSON.stringify(list));
  } catch {}
}

function isFav(no) {
  return loadFavs().some((f) => f.no === String(no));
}

function updateFavBtn() {
  if (!currentRoute) {
    favBtn.disabled = true;
    favBtn.classList.remove("is-fav");
    return;
  }
  favBtn.disabled = false;
  const on = isFav(currentRoute.no);
  favBtn.classList.toggle("is-fav", on);
  favBtn.title = on ? "Favorilerden çıkar" : "Favorilere ekle";
}

function renderFavStrip() {
  const favs = loadFavs();
  if (!favs.length) {
    favStrip.style.display = "none";
    favStrip.innerHTML = "";
    return;
  }
  favStrip.style.display = "flex";
  const curNo = currentRoute ? String(currentRoute.no) : "";
  favStrip.innerHTML = favs
    .map((f) => {
      const safeNo = escapeHtml(f.no);
      const safeName = escapeHtml(f.name || "");
      return `
        <span class="fav-tag ${f.no === curNo ? "active" : ""}" data-no="${safeNo}" title="${safeName}">
          <span>${safeNo}</span>
          <span class="x-del" data-del="${safeNo}">&times;</span>
        </span>
      `;
    })
    .join("");
}

favBtn.addEventListener("click", () => {
  if (!currentRoute) return;
  let favs = loadFavs();
  const no = String(currentRoute.no);
  if (favs.some((f) => f.no === no)) favs = favs.filter((f) => f.no !== no);
  else favs = [{ no, name: String(currentRoute.name || "") }, ...favs].slice(0, 12);
  saveFavs(favs);
  updateFavBtn();
  renderFavStrip();
});

favStrip.addEventListener("click", (e) => {
  const del = e.target.closest(".x-del");
  if (del) {
    e.stopPropagation();
    saveFavs(loadFavs().filter((f) => f.no !== del.dataset.del));
    updateFavBtn();
    renderFavStrip();
    return;
  }
  const tag = e.target.closest(".fav-tag");
  if (tag) selectRoute(tag.dataset.no);
});
renderFavStrip();

// ====== KONUMUM & EN YAKIN DURAK ======
function drawUserLocation(lat, lon, accuracyM) {
  userLocLayer.clearLayers();
  if (accuracyM && accuracyM < 1500) {
    L.circle([lat, lon], {
      radius: accuracyM,
      color: "#13294b",
      weight: 1,
      fillColor: "#13294b",
      fillOpacity: 0.08
    }).addTo(userLocLayer);
  }
  const dot = L.divIcon({
    className: "",
    html: `<div class="user-dot"></div>`,
    iconSize: [15, 15],
    iconAnchor: [7.5, 7.5]
  });
  L.marker([lat, lon], { icon: dot, zIndexOffset: 400 }).bindTooltip("Konumunuz").addTo(userLocLayer);
}

function selectNearestStopOnCurrentDir(lat, lon) {
  const dirData = currentRoute?.dirs?.[currentDir];
  if (!dirData || !dirData.stops.length) return;
  let bestIdx = 0;
  let minDist = Infinity;
  dirData.stops.forEach((s, idx) => {
    const d = haversineM(lat, lon, s[2], s[3]);
    if (d < minDist) {
      minDist = d;
      bestIdx = idx;
    }
  });
  const nearest = dirData.stops[bestIdx];
  selectStop(bestIdx, true);
  if (minDist < 5000) {
    map.fitBounds(L.latLngBounds([[lat, lon], [nearest[2], nearest[3]]]), { padding: [80, 80], maxZoom: 16 });
  } else {
    map.setView([nearest[2], nearest[3]], 15);
  }
}

locateBtn.addEventListener("click", () => {
  if (!navigator.geolocation) return setStatus("Konum desteklenmiyor", "err");
  if (!window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
    return setStatus("GPS için HTTPS gerekir", "err");
  }
  locateBtn.disabled = true;
  setStatus("Konum alınıyor...", "idle");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      locateBtn.disabled = false;
      const { latitude: lat, longitude: lon, accuracy } = pos.coords;
      userCoords = { lat, lon };
      drawUserLocation(lat, lon, accuracy);
      if (currentRoute) selectNearestStopOnCurrentDir(lat, lon);
      else {
        map.setView([lat, lon], 15);
        setStatus("Konum bulundu", "idle");
      }
    },
    (err) => {
      locateBtn.disabled = false;
      setStatus(err.code === 1 ? "Konum izni verilmedi" : "Konum alınamadı", "err");
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 20000 }
  );
});

// ====== YARDIMCI BİÇİMLENDİRME ======
function isHubStop(stopId) {
  const list = stopRoutesMap[String(stopId)] || [];
  return new Set(list.map((e) => e.split(":")[0])).size >= MODEL.hubMinRoutes;
}

function isOutOfService(bus) {
  if (bus.staleSec >= MODEL.ghostSec) return true;
  if (!bus.isStale) return false;
  const total = shapeCumDist[shapeCumDist.length - 1] || 0;
  return bus.distM < MODEL.terminalM || bus.distM > total - MODEL.terminalM;
}

function formatDist(m) {
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 10) * 10} m`;
}

function formatClockAfter(sec) {
  return new Date(Date.now() + sec * 1000).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
}

function formatEtaMarkup(sec) {
  const safeSec = Math.max(0, Math.round(sec));
  if (safeSec < 60) return `${safeSec}<small>sn</small>`;
  const minutes = Math.floor(safeSec / 60);
  const seconds = safeSec % 60;
  return seconds < 5
    ? `${minutes}<small>dk</small>`
    : `${minutes}<small>dk</small> ${seconds}<small>sn</small>`;
}

// 1. Veri İndekslerini Yükle
fetch("data/stop_routes.json")
  .then((r) => (r.ok ? r.json() : {}))
  .then((d) => { stopRoutesMap = d || {}; })
  .catch(() => {});

fetch("data/stops.json")
  .then((r) => (r.ok ? r.json() : {}))
  .then((d) => {
    stopNames = d || {};
    if (document.activeElement === searchInput) renderSuggestions(searchInput.value);
  })
  .catch(() => {});

fetch("data/routes_index.json")
  .then((r) => r.json())
  .then((data) => {
    routesIndex = Array.isArray(data) ? data : [];
    if (!currentRoute && !stopView) setStatus(`${routesIndex.length} hat hazır`, "idle");
    const params = new URLSearchParams(location.search);
    const initialHat = params.get("hat");
    if (initialHat) {
      const match = routesIndex.find((r) => r.no.toLowerCase() === initialHat.trim().toLowerCase());
      if (match) selectRoute(match.no, params.get("yon"));
    }
  })
  .catch(() => setStatus("Veri indeksi yüklenemedi", "err"));

// 2. Arama Kutusu
function renderSuggestions(query) {
  const q = query.trim().toLocaleLowerCase("tr-TR");
  clearSearch.style.display = q ? "inline-flex" : "none";
  const list = q
    ? routesIndex.filter((r) => r.no.toLowerCase().startsWith(q) || r.name.toLocaleLowerCase("tr-TR").includes(q)).slice(0, 25)
    : routesIndex.slice(0, 25);

  const stopIds = /^\d{3,5}$/.test(q)
    ? Object.keys(stopNames).filter((id) => id.startsWith(q)).slice(0, 25)
    : [];

  sugBox.innerHTML = list
    .map((r) => `<div class="sug-item" data-no="${escapeHtml(r.no)}"><span class="sug-no">${escapeHtml(r.no)}</span><span class="sug-name">${escapeHtml(r.name)}</span></div>`)
    .concat(stopIds.map((id) => `<div class="sug-item" data-stop="${escapeHtml(id)}"><span class="sug-no is-stop">${escapeHtml(id)}</span><span class="sug-name">${escapeHtml(stopNames[id])} · Durak</span></div>`))
    .join("");
  sugBox.style.display = sugBox.innerHTML ? "block" : "none";
}

// ====== DURAK GÖRÜNÜMÜ ======
async function selectStopCode(stopId) {
  const safeStopId = String(stopId).trim();
  const session = coordinator.beginView(`stop:${safeStopId}`);
  activeViewSeq = session.seq;

  searchInput.value = safeStopId;
  clearSearch.style.display = "inline-flex";
  searchInput.blur();
  resetRouteView(false);
  clearIdle();

  const view = (stopView = { stopId: safeStopId, seq: session.seq, lines: [], lat: null, lon: null, rows: [], focusBus: null });
  const title = stopNames[safeStopId] || "Durak";
  panelBody.innerHTML = `<div class="welcome-state"><div class="welcome-title">${escapeHtml(title)}</div><div class="welcome-desc">Yaklaşan araçlar aranıyor...</div></div>`;

  const entries = stopRoutesMap[safeStopId] || [];
  const uniqueRouteNos = [...new Set(entries.map((e) => e.split(":")[0]))];
  const routePayloads = new Map();

  await Promise.all(
    uniqueRouteNos.map(async (rno) => {
      const { signal, cleanup } = coordinator.createScopedSignal(session.signal, CLIENT_TIMEOUT_MS);
      try {
        const res = await fetch(`data/routes/${encodeURIComponent(rno)}.json`, { signal });
        if (res.ok) routePayloads.set(rno, await res.json());
      } catch {
        // İptal veya bulunamayan hat atlanır
      } finally {
        cleanup();
      }
    })
  );

  if (!coordinator.isCurrentView(session.seq) || stopView !== view) return;

  const loaded = entries
    .map((entry) => {
      const [rno, dir] = entry.split(":");
      const routeData = routePayloads.get(rno);
      const dirData = routeData?.dirs?.[dir];
      if (!dirData) return null;
      const cum = buildCumDist(dirData.shape);
      const dists = computeStopDistances(dirData.stops, dirData.shape, cum);
      const idxs = dirData.stops.map((s, i) => (String(s[0]) === safeStopId ? i : -1)).filter((i) => i >= 0);
      return idxs.length ? { rno, dir, dirData, cum, dists, idxs } : null;
    })
    .filter(Boolean);

  view.lines = loaded;
  if (!view.lines.length) {
    panelBody.innerHTML = `<div class="welcome-state"><div class="welcome-title">${escapeHtml(title)}</div><div class="welcome-desc">Durak kodu ${escapeHtml(safeStopId)} · Bu durağa ait hat bilgisi bulunamadı.</div></div>`;
    return;
  }

  const first = view.lines[0];
  const s = first.dirData.stops[first.idxs[0]];
  view.lat = s[2];
  view.lon = s[3];
  L.circleMarker([view.lat, view.lon], { radius: 13, color: "#d92d20", weight: 2.5, fillColor: "#d92d20", fillOpacity: 0.16 }).addTo(selectedStopLayer);
  L.circleMarker([view.lat, view.lon], { radius: 6, color: "#ffffff", weight: 2, fillColor: "#d92d20", fillOpacity: 1 })
    .bindTooltip(`${escapeHtml(title)} (${escapeHtml(safeStopId)})`, { permanent: true, direction: "top", offset: [0, -10] })
    .addTo(selectedStopLayer);
  focusStop(view.lat, view.lon);
  startStopPolling(session.seq);
}

function focusStop(lat, lon, zoom = 16) {
  const panel = sidebar.getBoundingClientRect();
  const mobile = panel.width > window.innerWidth * 0.8;
  const offset = mobile ? L.point(0, (window.innerHeight - panel.top) / 2) : L.point(-panel.right / 2, 0);
  map.setView(map.unproject(map.project([lat, lon], zoom).add(offset), zoom), zoom);
}

function startStopPolling(seq = activeViewSeq) {
  clearIdle();
  if (document.hidden || !stopView || !stopView.lines.length || !coordinator.isCurrentView(seq)) return;
  coordinator.startSequentialPoll(seq, STOP_REFRESH_MS, (signal, tickSeq) => updateStopView(signal, tickSeq));
}

async function fetchStopBuses(stopId, signal) {
  const res = await fetch(`${WORKER_BASE}/?durak=${encodeURIComponent(stopId)}`, { signal });
  let json = null;
  try {
    json = await res.json();
  } catch {
    throw new Error("Geçersiz yanıt");
  }
  if (!res.ok || !Array.isArray(json)) throw new Error(json?.HataMesaj || `HTTP ${res.status}`);
  return json;
}

function buildStopRow(view, item, peak) {
  const lat = parseCoord(item.KoorX);
  const lon = parseCoord(item.KoorY);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const rno = String(item.HatNumarasi ?? "");
  const id = String(item.OtobusId ?? "");
  const key = `${rno}_${id}`;
  const now = Date.now();

  const mem = busMemory.get(key);
  const moved = !mem || Math.abs(mem.lat - lat) >= 0.00005 || Math.abs(mem.lon - lon) >= 0.00005;
  const lastMoved = moved ? now : mem.lastMoved;
  const moveDistM = mem ? haversineM(mem.lat, mem.lon, lat, lon) : 0;
  const moveBearingDeg = moveDistM >= 18 ? computeBearing(mem.lat, mem.lon, lat, lon) : (mem?.moveBearingDeg ?? null);

  let match = null;
  for (const line of view.lines.filter((l) => l.rno === rno)) {
    const lineKey = `${line.rno}:${line.dir}`;
    const projOpts = mem && mem.lineKey === lineKey && now - (mem.lastSeen || 0) < 180000
      ? { prevDistM: mem.distM, moveBearingDeg }
      : (moveBearingDeg !== null ? { moveBearingDeg } : null);
    const proj = projectOntoShape(lat, lon, line.dirData.shape, line.cum, 0, projOpts);
    const stopIdx = line.idxs.find((i) => proj.distM <= line.dists[i] + 60);
    if (stopIdx === undefined || proj.errM > MAX_OFF_ROUTE_M) continue;
    if (!match || proj.errM < match.errM) match = { line, lineKey, stopIdx, errM: proj.errM, distM: proj.distM };
  }

  let runningKmh = mem?.runningKmh || null;
  const hist = (mem?.history || []).filter((h) => now - h.t <= 120000);
  if (match) {
    if (mem?.lineKey && mem.lineKey !== match.lineKey) hist.length = 0;
    hist.push({ t: now, distM: match.distM });
    if (isRetrogradeMotion(hist)) return null;
    const trend = estimateRunningSpeed(hist, { stopDists: match.line.dists });
    if (trend) runningKmh = runningKmh ? runningKmh * 0.4 + trend.runningKmh * 0.6 : trend.runningKmh;
  }

  busMemory.set(key, {
    lat,
    lon,
    lastMoved,
    lastSeen: now,
    distM: match ? match.distM : null,
    lineKey: match ? match.lineKey : null,
    moveBearingDeg,
    runningKmh,
    history: hist
  });

  const staleSec = Math.round((now - lastMoved) / 1000);
  if (staleSec >= MODEL.ghostSec) return null;
  const isStale = staleSec >= MODEL.staleSec;
  if (match && isStale && match.distM < MODEL.terminalM) return null;

  const stopsLeft = Number(item.KalanDurakSayisi) || 0;
  const base = { key, id, rno, lat, lon, speedKmh: runningKmh, staleSec, isStale, stopsLeft, name: String(item.HatAdi || ""), live: false };
  const baseRunKmh = peak ? MODEL.fallbackRunningKmh.peak : MODEL.fallbackRunningKmh.off;

  if (match) {
    const { line, stopIdx, distM } = match;
    const remM = Math.max(0, line.dists[stopIdx] - distM);
    const dwell = computeWeightedDwell(distM, stopIdx, line.dirData.stops, peak, line.dists);
    const kmh = runningKmh && !isStale ? runningKmh * 0.65 + baseRunKmh * 0.35 : baseRunKmh;
    return {
      ...base,
      line,
      stopIdx,
      distM,
      remM,
      dwell,
      name: String(line.dirData.to || ""),
      bearing: computeShapeBearing(distM, line.dirData.shape, line.cum),
      etaSec: remM / (kmh / 3.6) + dwell.totalDwellSec
    };
  }

  return {
    ...base,
    line: null,
    remM: haversineM(lat, lon, view.lat, view.lon),
    bearing: computeBearing(lat, lon, view.lat, view.lon),
    etaSec: estimateEtaFromStopsLeft(stopsLeft, peak)
  };
}

async function updateStopView(signal, seq) {
  const view = stopView;
  if (!view || document.hidden || !coordinator.isCurrentView(seq) || view.seq !== seq) return;

  let items;
  try {
    items = await fetchStopBuses(view.stopId, signal);
  } catch (err) {
    if (signal.aborted || !coordinator.isCurrentView(seq) || stopView !== view) return;
    setStatus("Bağlantı hatası", "err");
    if (!view.rows.length) renderStopPanel(view, true);
    return;
  }
  if (!coordinator.isCurrentView(seq) || stopView !== view || signal.aborted) return;

  const snapId = ++pollSnapshotId;
  const nowMs = Date.now();
  etaTracker.prune(nowMs);
  const peak = isPeakHour();
  const rows = items.map((item) => buildStopRow(view, item, peak)).filter(Boolean);
  rows.sort((a, b) => a.etaSec - b.etaSec);

  await Promise.all(
    rows.filter((r) => r.line && r.remM > 150).slice(0, 3).map(async (r) => {
      const tt = await getRouteLockedTraffic(r, r.stopIdx, r.line.dists[r.stopIdx], r.line, signal);
      if (!tt.enabled || tt.travelTimeSec === null) return;
      const factor = tt.vehicleMode === "bus" ? MODEL.tomtomFactor.bus : MODEL.tomtomFactor.car;
      r.etaSec = tt.travelTimeSec * factor + r.dwell.totalDwellSec;
      r.live = true;
      etaTracker.rememberPace(`${r.line.rno}_${r.line.dir}_${r.id}`, tt.travelTimeSec * factor, r.remM, nowMs);
    })
  );

  if (!coordinator.isCurrentView(seq) || stopView !== view || signal.aborted) return;

  for (const r of rows) {
    if (!r.line) continue;
    const key = `${r.line.rno}_${r.line.dir}_${r.id}`;
    const pace = etaTracker.recentPace(key, nowMs);
    if (!r.live && pace !== null) r.etaSec = r.remM * pace + r.dwell.totalDwellSec;
    r.etaSec = etaTracker.consistentEta(key, snapId, r.line.dists[r.stopIdx], r.etaSec, r.live, nowMs);
  }

  rows.sort((a, b) => a.etaSec - b.etaSec);
  view.rows = rows;

  renderStopBuses(view);
  renderStopPanel(view, false);
  setStatus(
    `${rows.length} araç · ${new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`,
    "live"
  );
}

function renderStopBuses(view) {
  const seen = new Set();
  for (const r of view.rows) {
    seen.add(r.key);
    const icon = makeBusIcon(r.rno, r.bearing, r.isStale);
    const popup = `<b>Hat ${escapeHtml(r.rno)}</b> · Araç #${escapeHtml(r.id)}<br>${Number(r.stopsLeft) || 0} durak kaldı`;
    const entry = busMarkers.get(r.key);
    if (entry) {
      entry.marker.setIcon(icon);
      entry.marker.setPopupContent(popup);
      animateMarker(entry, r.lat, r.lon, 1100);
    } else {
      const marker = L.marker([r.lat, r.lon], { icon, zIndexOffset: 500 }).bindPopup(popup).addTo(busLayer);
      busMarkers.set(r.key, { marker, lat: r.lat, lon: r.lon, animId: null });
    }
  }
  for (const [key, entry] of busMarkers.entries()) {
    if (seen.has(key)) continue;
    if (entry.animId) cancelAnimationFrame(entry.animId);
    busLayer.removeLayer(entry.marker);
    busMarkers.delete(key);
  }
  drawStopApproach(view);
}

function drawStopApproach(view) {
  approachLayer.clearLayers();
  const r = view.rows.find((x) => x.key === view.focusBus) || view.rows[0];
  if (!r || !r.line) return;
  const pts = sliceShape(r.distM, r.line.dists[r.stopIdx], r.line.dirData.shape, r.line.cum);
  if (pts.length < 2) return;
  L.polyline(pts, { color: "#0c1d36", weight: 7, opacity: 0.85 }).addTo(approachLayer);
  L.polyline(pts, { color: "#2563eb", weight: 4.5, opacity: 1 }).addTo(approachLayer);
}

function renderStopPanel(view, failed) {
  const items = view.rows
    .map((r) => {
      const near = r.line ? r.remM < 120 : r.stopsLeft === 0;
      const source = !r.line ? "durak sayısından tahmin" : r.live ? "canlı trafik" : "yaklaşık";
      const dist = r.line ? `${formatDist(r.remM)} · ` : "";
      return `
        <div class="eta-item stop-bus" data-key="${escapeHtml(r.key)}">
          <div class="eta-item-top">
            <div>
              <div class="line-head"><span class="line-badge">${escapeHtml(r.rno)}</span><span class="line-name">${escapeHtml(r.name)}</span></div>
              <div class="eta-bus-dist">${dist}${Number(r.stopsLeft) || 0} durak kaldı · ${source}</div>
            </div>
            <div class="eta-time-box">
              <div class="eta-val">${near ? "Durakta" : `${Math.max(1, Math.round(r.etaSec / 60))}<small>dk</small>`}</div>
              <div class="eta-arr">${near ? "Şimdi" : formatClockAfter(r.etaSec)}</div>
            </div>
          </div>
          ${r.isStale ? `<div class="eta-stale">${r.staleSec >= 60 ? `${Math.floor(r.staleSec / 60)} dk` : `${r.staleSec} sn`} konum değişmedi · tahmin belirsiz</div>` : ""}
        </div>`;
    })
    .join("");

  const onTheWay = new Set(view.rows.map((r) => r.rno));
  const order = (d) => (d ? `${d.tomorrow ? 1 : 0}${d.time}` : "9");
  const waiting = view.lines
    .filter((l) => !onTheWay.has(l.rno))
    .map((l) => ({ ...l, dep: getNextPlannedDeparture(l.dirData.sched) }))
    .sort((a, b) => order(a.dep).localeCompare(order(b.dep)));

  const waitingHtml = waiting
    .map(
      (l) => `
        <div class="eta-item wait-line" data-rno="${escapeHtml(l.rno)}" data-dir="${escapeHtml(l.dir)}" data-stop-id="${escapeHtml(view.stopId)}">
          <div class="eta-item-top">
            <div>
              <div class="line-head"><span class="line-badge is-waiting">${escapeHtml(l.rno)}</span><span class="line-name">${escapeHtml(l.dirData.to)}</span></div>
              <div class="eta-bus-dist">Kalkış yeri: ${escapeHtml(l.dirData.from)}</div>
            </div>
            <div class="eta-time-box">
              <div class="wait-time">${l.dep ? escapeHtml(l.dep.time) : "—"}</div>
              <div class="eta-arr">${!l.dep ? "sefer yok" : l.dep.tomorrow ? "yarın" : "planlı kalkış"}</div>
            </div>
          </div>
        </div>`
    )
    .join("");

  const empty = failed
    ? `<div class="sched-empty">Canlı veri alınamadı, yeniden denenecek.</div>`
    : `<div class="sched-empty">Bu durağa yaklaşan aktif araç görünmüyor.</div>`;
  const scroll = panelBody.scrollTop;
  panelBody.innerHTML = `
    <div class="welcome-state">
      <div class="welcome-title">${escapeHtml(stopNames[view.stopId] || "Durak")}</div>
      <div class="welcome-desc">Durak kodu ${escapeHtml(view.stopId)}</div>
      <div class="quick-label">Yaklaşan otobüsler</div>
      ${items || empty}
      ${waiting.length ? `<div class="quick-label">${failed ? "Planlı kalkışlar" : "Yaklaşan aracı olmayan hatlar"} (${waiting.length})</div>${waitingHtml}` : ""}
    </div>`;
  panelBody.scrollTop = scroll;
}

async function openRouteAtStop(rno, dir, stopId) {
  await selectRoute(rno, dir, Number(stopId));
  const s = currentRoute?.dirs?.[currentDir]?.stops[selectedStopIdx];
  if (s) map.setView([s[2], s[3]], 16);
}

function resetRouteView(stopPoll = true) {
  if (stopPoll) coordinator.stopPoll();
  clearTransientVehicleState();
  currentRoute = null;
  selectedStopIdx = null;
  etaDrawer.style.display = "none";
  dirSection.style.display = "none";
  routeLayer.clearLayers();
  approachLayer.clearLayers();
  stopLayer.clearLayers();
  selectedStopLayer.clearLayers();
  routePlaque.textContent = "—";
  routePlaque.classList.remove("has-route");
  updateFavBtn();
  renderFavStrip();
  setStatus("Durak seçildi", "idle");
  try {
    const nextUrl = new URL(location.href);
    nextUrl.searchParams.delete("hat");
    nextUrl.searchParams.delete("yon");
    history.replaceState(null, "", nextUrl);
  } catch {}
}

function pickSuggestion(item) {
  sugBox.style.display = "none";
  if (item.dataset.stop) selectStopCode(item.dataset.stop);
  else selectRoute(item.dataset.no);
}

searchInput.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const q = searchInput.value.trim();
  const item = sugBox.querySelector(`[data-stop="${CSS.escape(q)}"]`) || sugBox.querySelector(".sug-item");
  if (item && q) {
    searchInput.blur();
    pickSuggestion(item);
  }
});

searchInput.addEventListener("input", (e) => renderSuggestions(e.target.value));
searchInput.addEventListener("focus", (e) => {
  searchInput.select();
  renderSuggestions(currentRoute && e.target.value === currentRoute.name ? "" : e.target.value);
});
clearSearch.addEventListener("click", () => {
  searchInput.value = "";
  clearSearch.style.display = "none";
  searchInput.focus();
  renderSuggestions("");
});
document.addEventListener("click", (e) => {
  if (!e.target.closest(".search-box")) sugBox.style.display = "none";
});
sugBox.addEventListener("click", (e) => {
  const item = e.target.closest(".sug-item");
  if (item) pickSuggestion(item);
});

// 3. Hat Seçimi (viewSeq yarış korumalı)
async function selectRoute(hatNo, preferredDir = null, preserveStopId = null) {
  const cleanNo = String(hatNo || "").trim();
  const session = coordinator.beginView(`route:${cleanNo}`);
  activeViewSeq = session.seq;

  stopView = null;
  clearTransientVehicleState();
  selectedStopIdx = null;
  etaDrawer.style.display = "none";
  routeLayer.clearLayers();
  approachLayer.clearLayers();
  stopLayer.clearLayers();
  selectedStopLayer.clearLayers();

  setStatus(`Hat ${cleanNo} yükleniyor...`, "idle");

  let loadedRoute;
  const { signal, cleanup } = coordinator.createScopedSignal(session.signal, CLIENT_TIMEOUT_MS);
  try {
    const res = await fetch(`data/routes/${encodeURIComponent(cleanNo)}.json`, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    loadedRoute = await res.json();
  } catch (err) {
    if (!coordinator.isCurrentView(session.seq) || session.signal.aborted) return;
    setStatus(`Hat ${cleanNo} bulunamadı`, "err");
    return;
  } finally {
    cleanup();
  }

  if (!coordinator.isCurrentView(session.seq)) return;

  currentRoute = loadedRoute;
  routePlaque.textContent = currentRoute.no;
  routePlaque.classList.add("has-route");
  searchInput.value = currentRoute.name;
  clearSearch.style.display = "inline-flex";

  const dirKeys = Object.keys(currentRoute.dirs).sort();
  currentDir = preferredDir !== null && dirKeys.includes(String(preferredDir)) ? String(preferredDir) : (dirKeys[0] || "0");

  try {
    const nextUrl = new URL(location.href);
    nextUrl.searchParams.set("hat", currentRoute.no);
    nextUrl.searchParams.set("yon", currentDir);
    history.replaceState(null, "", nextUrl);
  } catch {}

  updateFavBtn();
  renderFavStrip();
  renderDirSegment(dirKeys);
  drawDirection(!userCoords && !preserveStopId);
  renderTimeline();

  if (preserveStopId !== null) {
    const stops = currentRoute.dirs[currentDir]?.stops || [];
    const matchIdx = stops.findIndex((s) => Number(s[0]) === Number(preserveStopId));
    if (matchIdx >= 0) selectStop(matchIdx, true);
  } else if (userCoords) {
    selectNearestStopOnCurrentDir(userCoords.lat, userCoords.lon);
  }

  startPolling(session.seq);
}

function renderDirSegment(dirKeys) {
  dirSection.style.display = "block";
  dirSegment.className = dirKeys.length <= 1 ? "dir-segment single" : "dir-segment";
  dirSegment.innerHTML = dirKeys
    .map((d) => {
      const info = currentRoute.dirs[d];
      const safeDir = escapeHtml(d);
      const safeTitle = escapeHtml(`${info.from} → ${info.to}`);
      return `
        <button class="dir-tab ${d === currentDir ? "active" : ""}" data-dir="${safeDir}" title="${safeTitle}">
          <span class="dir-sub">Yön ${Number(d) + 1} · Hedef</span>
          <span class="dir-dest">${escapeHtml(info.to)}</span>
        </button>
      `;
    })
    .join("");
}

dirSegment.addEventListener("click", (e) => {
  const btn = e.target.closest(".dir-tab");
  if (!btn || !currentRoute || btn.dataset.dir === currentDir) return;
  currentDir = btn.dataset.dir;

  const session = coordinator.beginView(`route:${currentRoute.no}:${currentDir}`);
  activeViewSeq = session.seq;

  selectedStopIdx = null;
  etaDrawer.style.display = "none";
  selectedStopLayer.clearLayers();
  approachLayer.clearLayers();
  clearTransientVehicleState();

  try {
    const nextUrl = new URL(location.href);
    nextUrl.searchParams.set("yon", currentDir);
    history.replaceState(null, "", nextUrl);
  } catch {}

  renderDirSegment(Object.keys(currentRoute.dirs).sort());
  drawDirection(false);
  renderTimeline();
  if (userCoords) selectNearestStopOnCurrentDir(userCoords.lat, userCoords.lon);
  startPolling(session.seq);
});

etaClose.addEventListener("click", () => {
  selectedStopIdx = null;
  selectedStopLayer.clearLayers();
  approachLayer.clearLayers();
  etaDrawer.style.display = "none";
  renderTimeline();
});

etaBody.addEventListener("click", (e) => {
  const chip = e.target.closest(".other-chip");
  if (!chip) return;
  selectRoute(chip.dataset.rno, chip.dataset.dir, Number(chip.dataset.stopId));
});

// 4. Harita Güzergâh & Durak Çizimi
function drawDirection(fitBounds) {
  routeLayer.clearLayers();
  approachLayer.clearLayers();
  stopLayer.clearLayers();
  selectedStopLayer.clearLayers();
  const dirData = currentRoute.dirs[currentDir];
  if (!dirData) return;

  shapeCumDist = buildCumDist(dirData.shape);
  stopDistList = computeStopDistances(dirData.stops, dirData.shape, shapeCumDist);

  L.polyline(dirData.shape, { color: "#13294b", weight: 6, opacity: 0.18 }).addTo(routeLayer);
  const poly = L.polyline(dirData.shape, { color: "#13294b", weight: 3.5, opacity: 0.72 }).addTo(routeLayer);

  dirData.stops.forEach((s, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === dirData.stops.length - 1;
    L.circleMarker([s[2], s[3]], {
      radius: isFirst || isLast ? 6 : 4,
      color: isFirst ? "#047857" : isLast ? "#b91c1c" : "#13294b",
      weight: 2,
      fillColor: isFirst ? "#0e9f6e" : isLast ? "#d92d20" : "#ffffff",
      fillOpacity: 1
    })
      .on("click", () => selectStop(idx, true))
      .bindTooltip(`${idx + 1}. ${escapeHtml(s[1])}`, { direction: "top" })
      .addTo(stopLayer);
  });

  if (fitBounds && dirData.shape.length) {
    const isMobile = window.innerWidth <= 768;
    map.fitBounds(poly.getBounds(), {
      paddingTopLeft: isMobile ? [30, 70] : [415, 60],
      paddingBottomRight: isMobile ? [30, Math.round(window.innerHeight * 0.5)] : [40, 40]
    });
  }
}

// 5. Dikey Durak Şeması
function renderTimeline() {
  const dirData = currentRoute?.dirs?.[currentDir];
  if (!dirData) return;

  const stops = dirData.stops;
  const totalKm = (shapeCumDist[shapeCumDist.length - 1] || 0) / 1000;

  const busesBeforeStop = new Map();
  for (const b of latestActiveBuses) {
    if (isOutOfService(b)) continue;
    let targetIdx = stops.length - 1;
    for (let i = 0; i < stopDistList.length; i++) {
      if (stopDistList[i] >= b.distM - 30) {
        targetIdx = i;
        break;
      }
    }
    if (!busesBeforeStop.has(targetIdx)) busesBeforeStop.set(targetIdx, []);
    busesBeforeStop.get(targetIdx).push(b);
  }

  let html = `
    <div class="timeline-header">
      <span>${stops.length} Durak · ${totalKm.toFixed(1)} km</span>
      <span>${escapeHtml(dirData.from)}</span>
    </div>
    <div class="timeline-list">
  `;

  stops.forEach((s, idx) => {
    for (const b of busesBeforeStop.get(idx) || []) {
      const sp = b.isStale ? "Sabit" : b.speedKmh ? `${Math.round(b.speedKmh)} km/sa` : "Canlı";
      html += `
        <div class="tl-bus-gap" data-bus-lat="${Number(b.lat)}" data-bus-lon="${Number(b.lon)}">
          <div class="tl-bus-dot">
            <svg class="ico" style="width:10px;height:10px;stroke-width:2.2" viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="14" rx="2"/><path d="M4 11h16M8 17v2m8-2v2"/></svg>
          </div>
          <div class="tl-bus-text">
            <span>Araç #${escapeHtml(b.id)}</span>
            <span class="tl-bus-speed">${escapeHtml(sp)}</span>
          </div>
        </div>
      `;
    }

    const cls = [
      "tl-stop",
      idx === 0 ? "is-origin" : "",
      idx === stops.length - 1 ? "is-dest" : "",
      idx === selectedStopIdx ? "is-selected" : ""
    ].filter(Boolean).join(" ");

    const kmPos = ((stopDistList[idx] || 0) / 1000).toFixed(1);
    html += `
      <div class="${cls}" data-stop-idx="${idx}">
        <div class="tl-axis"><div class="tl-node"></div></div>
        <div class="tl-info">
          <div class="tl-name">${escapeHtml(s[1])}</div>
          <div class="tl-meta">${idx + 1}. durak · ${kmPos} km</div>
        </div>
      </div>
    `;
  });

  html += `</div>`;
  panelBody.innerHTML = html;
}

panelBody.addEventListener("click", (e) => {
  const chip = e.target.closest(".wait-line");
  if (chip) {
    openRouteAtStop(chip.dataset.rno, chip.dataset.dir, chip.dataset.stopId);
    return;
  }
  const stopBus = e.target.closest(".stop-bus");
  if (stopBus && stopView) {
    const r = stopView.rows.find((x) => x.key === stopBus.dataset.key);
    if (r) {
      stopView.focusBus = r.key;
      drawStopApproach(stopView);
      const mobile = sidebar.getBoundingClientRect().width > window.innerWidth * 0.8;
      map.fitBounds([[r.lat, r.lon], [stopView.lat, stopView.lon]], {
        paddingTopLeft: mobile ? [40, 90] : [sidebar.getBoundingClientRect().right + 40, 90],
        paddingBottomRight: mobile ? [40, window.innerHeight - sidebar.getBoundingClientRect().top + 30] : [60, 60],
        maxZoom: 16
      });
    }
    return;
  }
  const qCard = e.target.closest(".quick-card");
  if (qCard) {
    selectRoute(qCard.dataset.quick);
    return;
  }

  const busRow = e.target.closest(".tl-bus-gap");
  if (busRow) {
    map.setView([Number(busRow.dataset.busLat), Number(busRow.dataset.busLon)], Math.max(map.getZoom(), 15));
    return;
  }
  const stopRow = e.target.closest(".tl-stop");
  if (stopRow) {
    const idx = Number(stopRow.dataset.stopIdx);
    selectStop(idx, false);
    const s = currentRoute.dirs[currentDir].stops[idx];
    if (s && !map.getBounds().contains([s[2], s[3]])) map.panTo([s[2], s[3]]);
  }
});

function selectStop(idx, scrollIntoTimeline = false) {
  const dirData = currentRoute?.dirs?.[currentDir];
  if (!dirData || !dirData.stops[idx]) return;
  selectedStopIdx = idx;

  const s = dirData.stops[idx];
  selectedStopLayer.clearLayers();
  L.circleMarker([s[2], s[3]], {
    radius: 12,
    color: "#d92d20",
    weight: 2.5,
    fillColor: "#d92d20",
    fillOpacity: 0.16
  }).addTo(selectedStopLayer);
  L.circleMarker([s[2], s[3]], {
    radius: 5,
    color: "#ffffff",
    weight: 2,
    fillColor: "#d92d20",
    fillOpacity: 1
  }).addTo(selectedStopLayer);

  etaTitle.textContent = `${s[1]} (${idx + 1}. durak)`;
  if (userCoords) {
    const dWalk = haversineM(userCoords.lat, userCoords.lon, s[2], s[3]);
    const walkMin = Math.max(1, Math.round((dWalk * 1.25) / 75));
    etaSub.textContent = `Konumunuza ${formatDist(dWalk)} (~${walkMin} dk yürüme)`;
  } else {
    etaSub.textContent = "";
  }

  etaDrawer.style.display = "block";
  renderTimeline();

  if (scrollIntoTimeline) {
    const row = panelBody.querySelector(`.tl-stop[data-stop-idx="${idx}"]`);
    if (row) row.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  updateEtaPanel(true, coordinator.getActiveViewSignal(), activeViewSeq);
}

// 6. Akıcı Otobüs İkonu Güncelleme
function makeBusIcon(routeNo, bearingDeg, isStale) {
  return L.divIcon({
    className: "",
    html: `
      <div class="bus-wrap ${isStale ? "stale" : ""}">
        <div class="bus-arrow-ring" style="transform: rotate(${Math.round(Number(bearingDeg) || 0)}deg)">
          <div class="bus-arrow"></div>
        </div>
        <div class="bus-marker">${escapeHtml(routeNo)}</div>
      </div>
    `,
    iconSize: [48, 48],
    iconAnchor: [24, 24]
  });
}

function animateMarker(entry, toLat, toLon, durationMs = 1100) {
  if (entry.animId) cancelAnimationFrame(entry.animId);
  const fromLat = entry.lat;
  const fromLon = entry.lon;
  const jumpM = haversineM(fromLat, fromLon, toLat, toLon);

  if (jumpM < 2 || jumpM > 2000) {
    entry.lat = toLat;
    entry.lon = toLon;
    entry.marker.setLatLng([toLat, toLon]);
    return;
  }

  const start = performance.now();
  function step(now) {
    const p = Math.min(1, (now - start) / durationMs);
    const ease = 1 - Math.pow(1 - p, 3);
    const lat = fromLat + (toLat - fromLat) * ease;
    const lon = fromLon + (toLon - fromLon) * ease;
    entry.lat = lat;
    entry.lon = lon;
    entry.marker.setLatLng([lat, lon]);
    if (p < 1) entry.animId = requestAnimationFrame(step);
    else entry.animId = null;
  }
  entry.animId = requestAnimationFrame(step);
}

// 7. Ardışık Polling (Slow 3G öz-iptalsiz setTimeout döngüsü)
function startPolling(seq = activeViewSeq) {
  clearIdle();
  if (document.hidden || !currentRoute || !coordinator.isCurrentView(seq)) return;
  coordinator.startSequentialPoll(seq, REFRESH_MS, (signal, tickSeq) => fetchLiveBuses(signal, tickSeq));
}

async function fetchLiveBuses(signal, seq) {
  if (!currentRoute || document.hidden || !coordinator.isCurrentView(seq)) return;

  const routeSnap = currentRoute;
  const dirSnap = currentDir;
  const dirData = routeSnap.dirs[dirSnap];
  if (!dirData) return;

  try {
    const res = await fetch(`${WORKER_BASE}/?hat=${encodeURIComponent(routeSnap.no)}`, { signal });
    let json = null;
    try {
      json = await res.json();
    } catch {
      throw new Error("Geçersiz yanıt");
    }
    if (!res.ok || json?.HataVarMi) {
      throw new Error(json?.HataMesaj || `HTTP ${res.status}`);
    }
    if (!coordinator.isCurrentView(seq) || signal.aborted || currentRoute !== routeSnap || currentDir !== dirSnap) return;

    const now = Date.now();
    pollSnapshotId += 1;
    etaTracker.prune(now);

    const raw = Array.isArray(json.HatOtobusKonumlari) ? json.HatOtobusKonumlari : [];
    const bestByBusId = new Map();

    for (const item of raw) {
      const lat = parseCoord(item.KoorX);
      const lon = parseCoord(item.KoorY);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 37.8 || lat > 39.5 || lon < 26.2 || lon > 28.5) continue;
      if (!matchesRouteDirection(item.Yon, dirSnap, routeSnap.dirs, INVERT_API_YON)) continue;

      const busId = String(item.OtobusId ?? "");
      if (!busId) continue;

      const prevMem = busMemory.get(busId);
      const hasRecentMem = Boolean(prevMem && now - (prevMem.lastSeen || 0) < 180000);
      const moveDistM = hasRecentMem ? haversineM(prevMem.lat, prevMem.lon, lat, lon) : 0;
      const moveBearingDeg = moveDistM >= 18
        ? computeBearing(prevMem.lat, prevMem.lon, lat, lon)
        : (hasRecentMem ? (prevMem.moveBearingDeg ?? null) : null);

      const proj = projectOntoShape(
        lat,
        lon,
        dirData.shape,
        shapeCumDist,
        0,
        hasRecentMem ? { prevDistM: prevMem.distM, moveBearingDeg } : null
      );
      if (proj.errM > MAX_OFF_ROUTE_M) continue;

      const prev = bestByBusId.get(busId);
      if (!prev || proj.errM < prev.errM) {
        bestByBusId.set(busId, {
          id: busId,
          lat,
          lon,
          errM: proj.errM,
          distM: proj.distM,
          yon: item.Yon,
          moveBearingDeg
        });
      }
    }

    const acceptedBuses = [];
    for (const bus of bestByBusId.values()) {
      const mem = busMemory.get(bus.id) || {
        lat: bus.lat,
        lon: bus.lon,
        lastMoved: now,
        lastSeen: now,
        distM: bus.distM,
        moveBearingDeg: bus.moveBearingDeg,
        history: [],
        runningKmh: null
      };
      const moved = Math.abs(mem.lat - bus.lat) >= 0.00005 || Math.abs(mem.lon - bus.lon) >= 0.00005;
      const lastMoved = moved ? now : mem.lastMoved;

      const hist = mem.history.filter((h) => now - h.t <= 120000);
      hist.push({ t: now, distM: bus.distM });

      if (isRetrogradeMotion(hist)) {
        busMemory.set(bus.id, {
          lat: bus.lat,
          lon: bus.lon,
          lastMoved,
          lastSeen: now,
          distM: bus.distM,
          moveBearingDeg: bus.moveBearingDeg,
          history: hist,
          runningKmh: null
        });
        continue;
      }

      const trend = estimateRunningSpeed(hist, { stopDists: stopDistList });
      const runningKmh = trend
        ? (mem.runningKmh ? mem.runningKmh * 0.35 + trend.runningKmh * 0.65 : trend.runningKmh)
        : (mem.runningKmh && now - lastMoved < MODEL.staleSec * 1000 ? mem.runningKmh : null);

      busMemory.set(bus.id, {
        lat: bus.lat,
        lon: bus.lon,
        lastMoved,
        lastSeen: now,
        distM: bus.distM,
        moveBearingDeg: bus.moveBearingDeg,
        history: hist,
        runningKmh
      });

      const staleSec = Math.round((now - lastMoved) / 1000);
      const isStale = staleSec >= MODEL.staleSec;
      const bearing = computeShapeBearing(bus.distM, dirData.shape, shapeCumDist);

      acceptedBuses.push({
        ...bus,
        runningKmh,
        speedKmh: runningKmh,
        speedSamples: trend?.sampleCount || 0,
        speedSpanSec: trend?.spanSec || 0,
        staleSec,
        isStale,
        bearing
      });
    }

    const acceptedIds = new Set(acceptedBuses.map((b) => b.id));
    for (const [id, entry] of busMarkers.entries()) {
      if (!acceptedIds.has(id)) {
        if (entry.animId) cancelAnimationFrame(entry.animId);
        busLayer.removeLayer(entry.marker);
        busMarkers.delete(id);
      }
    }

    latestActiveBuses = acceptedBuses;

    for (const bus of acceptedBuses) {
      const speedText = bus.speedKmh ? `${Math.round(bus.speedKmh)} km/sa` : "Ölçülüyor";
      const popupHtml =
        `<b>Hat ${escapeHtml(routeSnap.no)}</b> · Araç #${escapeHtml(bus.id)}<br>` +
        `Hız: <b>${escapeHtml(speedText)}</b> · ${(bus.distM / 1000).toFixed(1)}. km` +
        (bus.isStale ? `<br>${Math.round(bus.staleSec / 60)} dk'dır sabit` : "");

      const icon = makeBusIcon(routeSnap.no, bus.bearing, bus.isStale);

      if (busMarkers.has(bus.id)) {
        const entry = busMarkers.get(bus.id);
        entry.marker.setIcon(icon);
        entry.marker.setPopupContent(popupHtml);
        animateMarker(entry, bus.lat, bus.lon, 1100);
      } else {
        const marker = L.marker([bus.lat, bus.lon], { icon, zIndexOffset: 500 })
          .bindPopup(popupHtml)
          .addTo(busLayer);
        busMarkers.set(bus.id, { marker, lat: bus.lat, lon: bus.lon, animId: null });
      }
    }

    const timeStr = new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    setStatus(`${acceptedBuses.length} araç · ${timeStr}`, "live");

    renderTimeline();
    if (selectedStopIdx !== null) {
      await updateEtaPanel(false, signal, seq);
    }
  } catch (err) {
    if (signal?.aborted || !coordinator.isCurrentView(seq)) return;
    setStatus("Bağlantı hatası", "err");
  }
}

// 8. Şerit Kilitli TomTom Canlı Trafik & Dwell Time ETA
function hasFreshTrafficCache(busId, stopIdx, busDistM) {
  const cached = trafficCache.get(`${currentRoute.no}_${currentDir}_${busId}_${stopIdx}`);
  return Boolean(cached && Date.now() - cached.ts < TRAFFIC_CACHE_MS && Math.abs(cached.distM - busDistM) < 250);
}

async function getRouteLockedTraffic(bus, stopIdx, stopDistM, line = null, parentSignal = null) {
  const dirData = line ? line.dirData : currentRoute?.dirs?.[currentDir];
  if (!dirData) return { enabled: false };
  const cum = line ? line.cum : shapeCumDist;
  const cacheKey = `${line ? line.rno : currentRoute.no}_${line ? line.dir : currentDir}_${bus.id}_${stopIdx}`;
  const cached = trafficCache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.ts < TRAFFIC_CACHE_MS && Math.abs(cached.distM - bus.distM) < 250) {
    return cached.data;
  }

  const remM = stopDistM - bus.distM;
  const startPt = sampleShapePointAt(bus.distM, dirData.shape, cum);
  const endPt = sampleShapePointAt(stopDistM, dirData.shape, cum);

  const wpCount = Math.min(10, Math.max(0, Math.floor(remM / 700) - 1));
  const pts = [startPt];
  for (let k = 1; k <= wpCount; k++) {
    pts.push(sampleShapePointAt(bus.distM + (remM * k) / (wpCount + 1), dirData.shape, cum));
  }
  pts.push(endPt);

  const routeParam = pts.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(":");
  const { signal, cleanup } = coordinator.createScopedSignal(parentSignal, 7500);
  try {
    const res = await fetch(`${WORKER_BASE}/?route=${encodeURIComponent(routeParam)}`, { signal });
    if (!res.ok) return { enabled: false };
    const data = await res.json();
    if (data.enabled && data.lengthM && remM > 300) {
      const ratio = data.lengthM / remM;
      if (ratio > 1.35 || ratio < 0.7) data.enabled = false;
    }
    trafficCache.set(cacheKey, { ts: now, distM: bus.distM, data });
    return data;
  } catch {
    return { enabled: false };
  } finally {
    cleanup();
  }
}

function computeWeightedDwell(busDistM, stopIdx, stops, peak, dists = stopDistList) {
  let totalDwellSec = 0;
  let count = 0;
  for (let i = 0; i < stopIdx; i++) {
    if (dists[i] > busDistM + 40 && dists[i] < dists[stopIdx] - 40) {
      count++;
      const dwellCfg = isHubStop(stops[i][0]) ? MODEL.dwellSec.hub : MODEL.dwellSec.stop;
      totalDwellSec += peak ? dwellCfg.peak : dwellCfg.off;
    }
  }
  return { totalDwellSec, count };
}

function renderOtherRoutesHtml(stopId) {
  const list = stopRoutesMap[String(stopId)] || [];
  const others = list
    .map((entry) => {
      const [rno, dir] = entry.split(":");
      return { rno, dir };
    })
    .filter((x) => x.rno !== String(currentRoute.no));

  if (!others.length) return "";
  return `
    <div class="other-routes">
      <div class="other-routes-lbl">Bu duraktan geçen diğer hatlar (${others.length})</div>
      <div class="other-routes-list">
        ${others.map((o) => `<button class="other-chip" data-rno="${escapeHtml(o.rno)}" data-dir="${escapeHtml(o.dir)}" data-stop-id="${escapeHtml(stopId)}">${escapeHtml(o.rno)}</button>`).join("")}
      </div>
    </div>
  `;
}

async function updateEtaPanel(showSkeleton = false, parentSignal = null, viewSeq = activeViewSeq) {
  const dirData = currentRoute?.dirs?.[currentDir];
  if (!dirData || selectedStopIdx === null || !coordinator.isCurrentView(viewSeq)) return;

  const reqSeq = ++etaReqSeq;
  const stopInfo = dirData.stops[selectedStopIdx];
  const stopId = stopInfo[0];
  const stopDistM = stopDistList[selectedStopIdx];
  const otherRoutesHtml = renderOtherRoutesHtml(stopId);

  const approaching = latestActiveBuses
    .filter((b) => !isOutOfService(b) && b.distM <= stopDistM + 60)
    .map((b) => ({ ...b, remM: Math.max(0, stopDistM - b.distM) }))
    .sort((a, b) => a.remM - b.remM);

  approachLayer.clearLayers();
  if (!approaching.length) {
    const nextDep = getNextPlannedDeparture(dirData.sched);
    const schedHtml = nextDep
      ? `
        <div class="sched-next">
          <span>Sonraki planlı kalkış (${escapeHtml(dirData.from)})</span>
          <span class="sched-time">${nextDep.tomorrow ? "Yarın " : ""}${escapeHtml(nextDep.time)}</span>
        </div>
      `
      : "";
    etaBody.innerHTML = `
      <div class="sched-empty">
        <div>Bu durağa yaklaşan aktif araç görünmüyor.</div>
        ${schedHtml}
      </div>
      ${otherRoutesHtml}
    `;
    return;
  }

  const needsFetch = approaching.slice(0, 2).some((b) => b.remM > 150 && !hasFreshTrafficCache(b.id, selectedStopIdx, b.distM));
  if (showSkeleton && needsFetch) {
    etaBody.innerHTML = `
      <div class="eta-skeleton">
        <div class="sk-line" style="width:45%"></div>
        <div class="sk-line" style="width:72%"></div>
        <div class="sk-line" style="width:92%;height:6px"></div>
      </div>
      ${otherRoutesHtml}
    `;
  }

  const movingSpeeds = latestActiveBuses.filter((b) => !b.isStale).map((b) => b.runningKmh).filter((v) => v && v >= 5);
  const corridorRunningKmh = movingSpeeds.length ? movingSpeeds.reduce((a, b) => a + b, 0) / movingSpeeds.length : null;
  const peak = isPeakHour();
  const snapId = pollSnapshotId;
  const nowMs = Date.now();

  const results = await Promise.all(
    approaching.slice(0, 3).map(async (b, idx) => {
      const dwell = computeWeightedDwell(b.distM, selectedStopIdx, dirData.stops, peak);
      const paceKey = `${currentRoute.no}_${currentDir}_${b.id}`;
      let tt = { enabled: false };
      if (idx < 2 && b.remM > 150) {
        tt = await getRouteLockedTraffic(b, selectedStopIdx, stopDistM, null, parentSignal);
      }

      const eta = computeBusStopEta({
        remM: b.remM,
        dwell,
        traffic: tt,
        busRunningKmh: b.runningKmh,
        speedSamples: b.speedSamples,
        isStale: b.isStale,
        corridorRunningKmh,
        paceSecPerM: etaTracker.recentPace(paceKey, nowMs),
        peak
      });
      if (eta.mode === "live") {
        etaTracker.rememberPace(paceKey, eta.liveDriveSec, b.remM, nowMs);
      }

      const totalSec = etaTracker.consistentEta(paceKey, snapId, stopDistM, eta.totalSec, eta.mode === "live", nowMs);
      const adjDriveSec = Math.max(0, totalSec - dwell.totalDwellSec);
      const rawDriveSum = eta.baseDriveSec + eta.delaySec;
      const scale = rawDriveSum > 0 ? adjDriveSec / rawDriveSum : 1;
      const baseDriveSec = eta.baseDriveSec * scale;
      const delaySec = eta.delaySec * scale;

      return {
        ...b,
        dwell,
        baseDriveSec,
        delaySec,
        baseDriveMin: Math.max(1, Math.round(baseDriveSec / 60)),
        delayMin: Math.round(delaySec / 60),
        dwellMin: Math.round(dwell.totalDwellSec / 60),
        etaSec: totalSec,
        etaMin: Math.max(1, Math.round(totalSec / 60)),
        mode: eta.mode,
        trafficSegments: tt.trafficSegments || []
      };
    })
  );

  if (reqSeq !== etaReqSeq || !coordinator.isCurrentView(viewSeq) || parentSignal?.aborted) return;

  results.sort((a, b) => a.etaSec - b.etaSec);

  const firstBus = results[0];
  const closestPts = sliceShape(firstBus.distM, stopDistM, dirData.shape, shapeCumDist);
  if (closestPts.length >= 2) {
    L.polyline(closestPts, { color: "#0c1d36", weight: 7, opacity: 0.85 }).addTo(approachLayer);
    L.polyline(closestPts, { color: "#2563eb", weight: 4.5, opacity: 1 }).addTo(approachLayer);
    for (const seg of firstBus.trafficSegments) {
      if (seg.coords && seg.coords.length >= 2) {
        const segColor = seg.level >= 3 ? "#d92d20" : seg.level === 2 ? "#f97316" : "#f59e0b";
        L.polyline(seg.coords, { color: segColor, weight: 4.5, opacity: 1 }).addTo(approachLayer);
      }
    }
  }

  let warnHtml = "";
  const headwayMin = getPlannedHeadwayMin(dirData.sched);
  const bunchLimitMin = headwayMin
    ? Math.min(MODEL.bunchMaxMin, Math.max(1, headwayMin * MODEL.bunchRatio))
    : 2;
  if (
    results.length >= 2 &&
    !results[0].isStale &&
    !results[1].isStale &&
    (results[1].etaSec - results[0].etaSec) / 60 <= bunchLimitMin
  ) {
    const planned = headwayMin ? `, planlı aralık ~${headwayMin} dk` : "";
    warnHtml = `
      <div class="bunch-banner">
        <svg class="ico" viewBox="0 0 24 24"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
        <span>Otobüs yığılması: İlk iki araç peş peşe (${results[0].etaMin} ve ${results[1].etaMin} dk${planned})</span>
      </div>
    `;
  }

  etaBody.innerHTML =
    warnHtml +
    results
      .map((r) => {
        const sum = Math.max(1, r.baseDriveSec + r.delaySec + r.dwell.totalDwellSec);
        const pBase = Math.round((r.baseDriveSec / sum) * 100);
        const pDelay = Math.round((r.delaySec / sum) * 100);
        const pDwell = Math.max(0, 100 - pBase - pDelay);

        const atStop = r.remM < 35 && !r.isStale;
        const veryNear = r.remM < 120 && !atStop;
        const arrivalVal = atStop ? "Durakta" : veryNear ? "Yakın" : formatEtaMarkup(r.etaSec);
        const clockStr = atStop ? "Şimdi" : veryNear ? "Durağa yaklaşıyor" : formatClockAfter(r.etaSec);
        const stopsText = r.dwell.count === 0 ? "Sonraki durak" : `${r.dwell.count} ara durak`;

        const delayText = r.mode === "live"
          ? (r.delayMin >= 1
              ? `<span class="leg-item leg-delay-hi"><span class="leg-dot" style="background:var(--crimson)"></span>Trafik +${r.delayMin} dk</span>`
              : `<span class="leg-item"><span class="leg-dot" style="background:var(--green)"></span>Trafik akıcı</span>`)
          : r.mode === "gps"
            ? `<span class="leg-item"><span class="leg-dot" style="background:var(--navy)"></span>Son GPS hareketi</span>`
            : r.mode === "pace"
              ? `<span class="leg-item"><span class="leg-dot" style="background:var(--navy)"></span>Son trafik hızı</span>`
              : `<span class="leg-item"><span class="leg-dot" style="background:var(--navy)"></span>Genel ortalama hız</span>`;

        const dwellText = r.dwell.count === 0
          ? ""
          : `<span class="leg-item"><span class="leg-dot" style="background:#94a3b8"></span>Duraklama +${r.dwellMin >= 1 ? `${r.dwellMin} dk` : `${r.dwell.totalDwellSec} sn`}</span>`;

        return `
          <div class="eta-item">
            <div class="eta-item-top">
              <div>
                <div class="eta-bus-id">ARAÇ #${escapeHtml(r.id)}</div>
                <div class="eta-bus-dist">${formatDist(r.remM)} · ${stopsText}</div>
              </div>
              <div class="eta-time-box">
                <div class="eta-val">${arrivalVal}</div>
                <div class="eta-arr">${clockStr}</div>
              </div>
            </div>
            ${r.isStale ? `<div class="eta-stale">${r.staleSec >= 60 ? `${Math.floor(r.staleSec / 60)} dk` : `${r.staleSec} sn`} konum değişmedi · tahmin belirsiz</div>` : ""}
            <div class="time-bar">
              <div class="tb-base" style="width:${pBase}%"></div>
              <div class="tb-delay" style="width:${pDelay}%"></div>
              <div class="tb-dwell" style="width:${pDwell}%"></div>
            </div>
            <div class="eta-legend">
              <span class="leg-item"><span class="leg-dot" style="background:var(--navy)"></span>Yol ${r.baseDriveMin} dk</span>
              ${delayText}
              ${dwellText}
            </div>
          </div>
        `;
      })
      .join("") +
    otherRoutesHtml;
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});
  });
}
