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
const LEGACY_FAV_KEY = "eshot_fav_routes_v1";
const FAV_ITEMS_KEY = "eshot_fav_items_v2";
const LAST_STATE_KEY = "eshot_last_state_v1";
const QUARTO_THEME_KEY = "quarto-color-scheme";

// ====== TEMA SENKRONİZASYONU (Quarto quarto-color-scheme + prefers-color-scheme) ======
function readStoredQuartoTheme() {
  try {
    const raw = localStorage.getItem(QUARTO_THEME_KEY);
    if (raw === "alternate" || raw === "dark") return true;
    if (raw === "default" || raw === "light") return false;
  } catch {}
  return null;
}

function resolveInitialDarkTheme() {
  const stored = readStoredQuartoTheme();
  if (stored !== null) return stored;
  return Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
}

let isDarkTheme = resolveInitialDarkTheme();
document.body.classList.toggle("quarto-dark", isDarkTheme);

// ====== HARİTA ======
const map = L.map("map", { zoomControl: false }).setView([38.435, 27.145], 12);
L.control.zoom({ position: "topright" }).addTo(map);

const CARTO_KEY = "cb1_5ro8_1_836860022ade45c4dfaa5c10";
const cartoUrl = (style) => `https://{s}.basemaps.cartocdn.com/rastertiles/${style}/{z}/{x}/{y}{r}.png?key=${CARTO_KEY}`;
const cartoAttr = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, &copy; <a href="https://carto.com/attributions">CARTO</a> | Veri: İzmir BB & TomTom';

const labelPane = map.createPane("labels");
labelPane.style.zIndex = 300;
labelPane.style.pointerEvents = "none";

const cartoLightTiles = L.tileLayer(cartoUrl("voyager_nolabels"), { maxZoom: 19, subdomains: "abcd", attribution: cartoAttr });
const cartoLightLabels = L.tileLayer(cartoUrl("voyager_only_labels"), { maxZoom: 19, subdomains: "abcd", pane: "labels" });
const cartoLightBase = L.layerGroup([cartoLightTiles, cartoLightLabels]);

// CARTO dark_all katmanının etiket ayrıştırılmış karşılığı (trafik şeritleri etiketlerin altında net kalır)
const cartoDarkTiles = L.tileLayer(cartoUrl("dark_nolabels"), { maxZoom: 19, subdomains: "abcd", attribution: cartoAttr });
const cartoDarkLabels = L.tileLayer(cartoUrl("dark_only_labels"), { maxZoom: 19, subdomains: "abcd", pane: "labels" });
const cartoDarkBase = L.layerGroup([cartoDarkTiles, cartoDarkLabels]);

const osmBase = L.tileLayer(
  "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  { maxZoom: 19, className: "osm-tile", attribution: "&copy; OpenStreetMap | Veri: İzmir BB & TomTom" }
);

function activeCartoLayer() {
  return isDarkTheme ? cartoDarkBase : cartoLightBase;
}

// CARTO API anahtarı yalnızca berkeediz.github.io Referer başlığına izin verir;
// yerel geliştirme ortamında veya Referer kırpan tarayıcılarda otomatik OSM altlığına düşülür.
const isLocalPreview = location.hostname === "localhost" || location.hostname === "127.0.0.1";
let usingCarto = !isLocalPreview;
const baseBtn = document.getElementById("baseToggle");
const baseLbl = document.getElementById("baseLbl");

function syncBasemapLayers() {
  map.removeLayer(cartoLightBase);
  map.removeLayer(cartoDarkBase);
  map.removeLayer(osmBase);
  if (usingCarto) {
    activeCartoLayer().addTo(map);
    if (baseLbl) baseLbl.textContent = "CARTO Harita";
  } else {
    osmBase.addTo(map);
    if (baseLbl) baseLbl.textContent = "OSM Harita";
  }
}

let cartoTileErrors = 0;
function onCartoTileError() {
  if (!usingCarto) return;
  cartoTileErrors += 1;
  if (cartoTileErrors >= 3) {
    usingCarto = false;
    syncBasemapLayers();
  }
}
cartoLightTiles.on("tileerror", onCartoTileError);
cartoDarkTiles.on("tileerror", onCartoTileError);
cartoLightTiles.on("tileload", () => { cartoTileErrors = 0; });
cartoDarkTiles.on("tileload", () => { cartoTileErrors = 0; });

syncBasemapLayers();

baseBtn.addEventListener("click", () => {
  usingCarto = !usingCarto;
  cartoTileErrors = 0;
  syncBasemapLayers();
});

// ====== CANLI TRAFİK KATMANI (crossOrigin: "anonymous" ile Referer kırpılmalarına dayanıklı) ======
const trafficBucket = () => Math.floor(Date.now() / 120000);
let trafficMode = "delay";
let lastTrafficRefresh = Date.now();

function trafficUrl(mode) {
  return `${WORKER_BASE}/traffic/{z}/{x}/{y}.png?mode=${mode}&b=${trafficBucket()}`;
}

const trafficPane = map.createPane("traffic");
trafficPane.style.zIndex = 250;
trafficPane.style.mixBlendMode = isDarkTheme ? "normal" : "multiply";
trafficPane.style.pointerEvents = "none";

const trafficLayer = L.tileLayer(trafficUrl("delay"), {
  minZoom: 10,
  maxZoom: 19,
  opacity: 0.9,
  pane: "traffic",
  crossOrigin: "anonymous"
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

// ====== DURUM & LAZY VERİ ÖNBELLEKLERİ ======
let routesIndex = [];
let stopRoutesMap = null;
let stopNames = null;
let stopCoordsMap = null;
let stopsPromise = null;
let stopRoutesPromise = null;
let stopCoordsPromise = null;
const routeJsonCache = new Map();
const routeJsonInFlight = new Map();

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
let activeSugIndex = -1;

// Tazelik & ağ dayanıklılığı durumu
let lastLiveSuccessMs = 0;
let lastLiveCount = 0;
let nextRetryAllowedAt = 0;

const busMemory = new Map();
const busMarkers = new Map();
const trafficCache = new Map();
const etaTracker = createEtaConsistencyTracker({ paceTtlMs: PACE_TTL_MS, arrivalTtlMs: ARRIVAL_TTL_MS });

const sidebar = document.getElementById("sidebar");
const sheetHandle = document.getElementById("sheetHandle");
const panelScroll = document.getElementById("panelScroll");
const routePlaque = document.getElementById("routePlaque");
const searchInput = document.getElementById("routeSearch");
const clearSearch = document.getElementById("clearSearch");
const sugBox = document.getElementById("suggestions");
const favBtn = document.getElementById("favBtn");
const favStrip = document.getElementById("favStrip");
const netBanner = document.getElementById("netBanner");
const locateBtn = document.getElementById("locateBtn");
const dirSection = document.getElementById("dirSection");
const dirSegment = document.getElementById("dirSegment");
const etaDrawer = document.getElementById("etaDrawer");
const etaFavStopBtn = document.getElementById("etaFavStopBtn");
const etaClose = document.getElementById("etaClose");
const etaTitle = document.getElementById("etaTitle");
const etaSub = document.getElementById("etaSub");
const etaBody = document.getElementById("etaBody");
const panelBody = document.getElementById("panelBody");
const statusPill = document.getElementById("statusPill");
const statusText = document.getElementById("statusText");
const pulseDot = document.getElementById("pulseDot");
const idleBtn = document.getElementById("idleResume");
const themeBtn = document.getElementById("themeToggle");
const themeLbl = document.getElementById("themeLbl");
const themeIco = document.getElementById("themeIco");
const themeColorMeta = document.getElementById("themeColorMeta");

const MOON_SVG_PATH = '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
const SUN_SVG_PATH = '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>';

function routeAccentHex() {
  return isDarkTheme ? "#6eb5c4" : "#365f69";
}

function syncThemeUi() {
  document.body.classList.toggle("quarto-dark", isDarkTheme);
  if (themeColorMeta) themeColorMeta.setAttribute("content", isDarkTheme ? "#111619" : "#365f69");
  trafficPane.style.mixBlendMode = isDarkTheme ? "normal" : "multiply";
  if (themeBtn) {
    themeBtn.setAttribute("aria-pressed", isDarkTheme ? "true" : "false");
    const nextActionLbl = isDarkTheme ? "Açık görünüme geç" : "Karanlık görünüme geç";
    themeBtn.title = nextActionLbl;
    themeBtn.setAttribute("aria-label", nextActionLbl);
  }
  if (themeLbl) themeLbl.textContent = isDarkTheme ? "Açık Mod" : "Gece Modu";
  if (themeIco) themeIco.innerHTML = isDarkTheme ? SUN_SVG_PATH : MOON_SVG_PATH;
}

function applyTheme(nextDark, persist = false) {
  isDarkTheme = Boolean(nextDark);
  if (persist) {
    try {
      localStorage.setItem(QUARTO_THEME_KEY, isDarkTheme ? "alternate" : "default");
    } catch {}
  }
  syncThemeUi();
  if (usingCarto) {
    map.removeLayer(cartoLightBase);
    map.removeLayer(cartoDarkBase);
    activeCartoLayer().addTo(map);
  }
  if (currentRoute) {
    const savedIdx = selectedStopIdx;
    drawDirection(false);
    if (savedIdx !== null && currentRoute.dirs[currentDir]?.stops?.[savedIdx]) {
      const s = currentRoute.dirs[currentDir].stops[savedIdx];
      L.circleMarker([s[2], s[3]], { radius: 13, color: "#d92d20", weight: 2.5, fillColor: "#d92d20", fillOpacity: 0.16 }).addTo(selectedStopLayer);
      L.circleMarker([s[2], s[3]], { radius: 5.5, color: "#ffffff", weight: 2, fillColor: "#d92d20", fillOpacity: 1 }).addTo(selectedStopLayer);
    }
  }
  if (userCoords) {
    drawUserLocation(userCoords.lat, userCoords.lon, userCoords.accuracy);
  }
}

syncThemeUi();

if (themeBtn) {
  themeBtn.addEventListener("click", () => applyTheme(!isDarkTheme, true));
}

if (window.matchMedia) {
  const darkMql = window.matchMedia("(prefers-color-scheme: dark)");
  const onMqlChange = (ev) => {
    if (readStoredQuartoTheme() === null) applyTheme(ev.matches, false);
  };
  if (typeof darkMql.addEventListener === "function") darkMql.addEventListener("change", onMqlChange);
}

window.addEventListener("storage", (e) => {
  if (e.key === QUARTO_THEME_KEY) applyTheme(resolveInitialDarkTheme(), false);
});

// ====== LAZY VERİ YÜKLEYİCİLERİ (İlk açılışta yalnızca routes_index.json indirilir) ======
async function ensureStopsLoaded() {
  if (stopNames) return stopNames;
  if (!stopsPromise) {
    stopsPromise = fetch("data/stops.json")
      .then((r) => (r.ok ? r.json() : {}))
      .then((d) => {
        stopNames = d || {};
        return stopNames;
      })
      .catch(() => {
        stopsPromise = null;
        return {};
      });
  }
  return stopsPromise;
}

async function ensureStopRoutesLoaded() {
  if (stopRoutesMap) return stopRoutesMap;
  if (!stopRoutesPromise) {
    stopRoutesPromise = fetch("data/stop_routes.json")
      .then((r) => (r.ok ? r.json() : {}))
      .then((d) => {
        stopRoutesMap = d || {};
        return stopRoutesMap;
      })
      .catch(() => {
        stopRoutesPromise = null;
        return {};
      });
  }
  return stopRoutesPromise;
}

async function ensureStopCoordsLoaded() {
  if (stopCoordsMap) return stopCoordsMap;
  if (!stopCoordsPromise) {
    stopCoordsPromise = fetch("data/stop_coords.json")
      .then((r) => (r.ok ? r.json() : {}))
      .then((d) => {
        stopCoordsMap = d || {};
        return stopCoordsMap;
      })
      .catch(() => {
        stopCoordsPromise = null;
        return {};
      });
  }
  return stopCoordsPromise;
}

async function fetchRouteJson(rno, signal = null) {
  const key = String(rno).trim();
  if (routeJsonCache.has(key)) return routeJsonCache.get(key);
  if (!signal && routeJsonInFlight.has(key)) return routeJsonInFlight.get(key);

  const p = fetch(`data/routes/${encodeURIComponent(key)}.json`, signal ? { signal } : undefined).then(async (res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const obj = await res.json();
    routeJsonCache.set(key, obj);
    return obj;
  });
  if (!signal) {
    routeJsonInFlight.set(key, p);
    p.finally(() => routeJsonInFlight.delete(key));
  }
  return p;
}

function popupOptions() {
  const mobile = window.innerWidth <= 768;
  return {
    autoPanPaddingTopLeft: mobile ? [18, 74] : [416, 74],
    autoPanPaddingBottomRight: mobile ? [68, Math.round(window.innerHeight * 0.52)] : [74, 44]
  };
}

// ====== VERİ TAZELİK SAYACI & AĞ UYARI BANDI ======
function formatFreshnessAge(ageSec) {
  if (ageSec < 5) return "Az önce";
  if (ageSec < 60) return `Son güncelleme ${ageSec} sn önce`;
  const min = Math.floor(ageSec / 60);
  return `Son güncelleme ${min} dk önce`;
}

function refreshLiveStatusTicker() {
  if (!lastLiveSuccessMs || (!currentRoute && !stopView) || idle || document.hidden) return;
  const ageSec = Math.max(0, Math.round((Date.now() - lastLiveSuccessMs) / 1000));
  const staleWarn = ageSec >= 25 || !navigator.onLine;
  statusText.textContent = `${lastLiveCount} araç · ${formatFreshnessAge(ageSec)}`;
  statusPill.className = !navigator.onLine ? "live-pill err" : (staleWarn ? "live-pill warn" : "live-pill");
  pulseDot.className = !navigator.onLine ? "pulse-dot idle" : (staleWarn ? "pulse-dot warn" : "pulse-dot");
}

setInterval(refreshLiveStatusTicker, 1000);

function showNetBanner(msg, isOffline = false) {
  if (!msg) {
    netBanner.style.display = "none";
    netBanner.textContent = "";
    netBanner.classList.remove("is-offline");
    return;
  }
  netBanner.textContent = msg;
  netBanner.classList.toggle("is-offline", isOffline);
  netBanner.style.display = "flex";
}

function markLiveSuccess(vehicleCount) {
  lastLiveCount = vehicleCount;
  lastLiveSuccessMs = Date.now();
  nextRetryAllowedAt = 0;
  if (navigator.onLine) showNetBanner("");
  refreshLiveStatusTicker();
}

window.addEventListener("offline", () => {
  showNetBanner("Çevrimdışı görünüyorsunuz · Son bilinen konumlar korunuyor, bağlantı gelince otomatik yenilenecek.", true);
  refreshLiveStatusTicker();
});

window.addEventListener("online", () => {
  showNetBanner("");
  nextRetryAllowedAt = 0;
  if (idle || document.hidden) return;
  if (trafficMode !== "off") {
    trafficLayer.setUrl(trafficUrl(trafficMode));
    lastTrafficRefresh = Date.now();
  }
  if (currentRoute && coordinator.isCurrentView(activeViewSeq)) startPolling(activeViewSeq);
  else if (stopView && coordinator.isCurrentView(activeViewSeq)) startStopPolling(activeViewSeq);
});

// ====== HAREKETSİZLİK & PAGE VISIBILITY ======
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
  if (!document.hidden && !idle && navigator.onLine && trafficMode !== "off") {
    trafficLayer.setUrl(trafficUrl(trafficMode));
    lastTrafficRefresh = Date.now();
  }
}, 120000);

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
  lastLiveSuccessMs = 0;
  lastLiveCount = 0;
}

function clearBusMarkers() {
  for (const entry of busMarkers.values()) {
    if (entry.animId) cancelAnimationFrame(entry.animId);
  }
  busMarkers.clear();
  busLayer.clearLayers();
}

// ====== MOBİL ALT ÇEKMECE: POINTER SÜRÜKLEME (MIN / MID / MAX) & ARAMA ODAK GENİŞLETME ======
let sheetState = 0; // 0: mid (50dvh), 1: max (82dvh), 2: min (136px)

function setSheetState(nextState) {
  sheetState = nextState;
  sidebar.style.height = "";
  sidebar.classList.toggle("sheet-max", sheetState === 1);
  sidebar.classList.toggle("sheet-min", sheetState === 2);
}

let dragInfo = null;
sheetHandle.addEventListener("pointerdown", (e) => {
  if (window.innerWidth > 768) return;
  const rect = sidebar.getBoundingClientRect();
  dragInfo = {
    pointerId: e.pointerId,
    startY: e.clientY,
    startH: rect.height,
    moved: false
  };
  sidebar.classList.add("is-dragging");
  try {
    sheetHandle.setPointerCapture(e.pointerId);
  } catch {}
});

sheetHandle.addEventListener("pointermove", (e) => {
  if (!dragInfo || e.pointerId !== dragInfo.pointerId) return;
  const dy = dragInfo.startY - e.clientY;
  if (Math.abs(dy) > 6) dragInfo.moved = true;
  if (!dragInfo.moved) return;
  const minH = 136;
  const maxH = Math.round(window.innerHeight * 0.86);
  const nextH = Math.max(minH, Math.min(maxH, Math.round(dragInfo.startH + dy)));
  sidebar.style.height = `${nextH}px`;
});

function finishSheetDrag(e) {
  if (!dragInfo || (e && e.pointerId !== dragInfo.pointerId)) return;
  const info = dragInfo;
  dragInfo = null;
  sidebar.classList.remove("is-dragging");
  try {
    sheetHandle.releasePointerCapture(info.pointerId);
  } catch {}

  if (!info.moved) {
    setSheetState((sheetState + 1) % 3);
    return;
  }
  const h = sidebar.getBoundingClientRect().height;
  const vh = window.innerHeight || 844;
  if (h < vh * 0.30) setSheetState(2);
  else if (h > vh * 0.65) setSheetState(1);
  else setSheetState(0);
}

sheetHandle.addEventListener("pointerup", finishSheetDrag);
sheetHandle.addEventListener("pointercancel", finishSheetDrag);

function setStatus(msg, mode = "idle") {
  statusText.textContent = msg;
  statusPill.className = mode === "err" ? "live-pill err" : (mode === "warn" ? "live-pill warn" : "live-pill");
  pulseDot.className = mode === "live" ? "pulse-dot" : (mode === "warn" ? "pulse-dot warn" : "pulse-dot idle");
}

// ====== FAVORİLER (HAT + DURAK) & SON SEÇİM KALICILIĞI (localStorage) ======
function loadFavItems() {
  try {
    const rawV2 = localStorage.getItem(FAV_ITEMS_KEY);
    if (rawV2) {
      const arr = JSON.parse(rawV2);
      if (Array.isArray(arr)) {
        return arr.filter((f) =>
          f &&
          (f.type === "route" || f.type === "stop") &&
          typeof f.id === "string" &&
          (f.type === "stop" ? /^\d{5}$/.test(f.id) : /^[0-9A-Za-z-]{1,8}$/.test(f.id))
        );
      }
    }
    const rawV1 = JSON.parse(localStorage.getItem(LEGACY_FAV_KEY) || "[]");
    if (Array.isArray(rawV1) && rawV1.length) {
      const migrated = rawV1
        .filter((f) => f && typeof f.no === "string" && /^[0-9A-Za-z-]{1,8}$/.test(f.no))
        .map((f) => ({ type: "route", id: f.no, name: String(f.name || "") }));
      saveFavItems(migrated);
      return migrated;
    }
  } catch {}
  return [];
}

function saveFavItems(list) {
  try {
    localStorage.setItem(FAV_ITEMS_KEY, JSON.stringify(list.slice(0, 16)));
  } catch {}
}

function isFavItem(type, id) {
  return loadFavItems().some((f) => f.type === type && f.id === String(id));
}

function toggleFavItem(type, id, name = "") {
  const cleanId = String(id);
  let favs = loadFavItems();
  if (favs.some((f) => f.type === type && f.id === cleanId)) {
    favs = favs.filter((f) => !(f.type === type && f.id === cleanId));
  } else {
    favs = [{ type, id: cleanId, name: String(name || "") }, ...favs].slice(0, 16);
  }
  saveFavItems(favs);
  updateFavControls();
  renderFavStrip();
}

function saveLastState(state) {
  try {
    localStorage.setItem(LAST_STATE_KEY, JSON.stringify(state));
  } catch {}
}

function loadLastState() {
  try {
    const obj = JSON.parse(localStorage.getItem(LAST_STATE_KEY) || "null");
    if (!obj || typeof obj !== "object") return null;
    if (obj.type === "route" && /^[0-9A-Za-z-]{1,8}$/.test(String(obj.hat || ""))) return obj;
    if (obj.type === "stop" && /^\d{5}$/.test(String(obj.durak || ""))) return obj;
  } catch {}
  return null;
}

function renderRecentBox() {
  const recentBox = document.getElementById("recentBox");
  if (!recentBox) return;
  const last = loadLastState();
  if (!last) {
    recentBox.style.display = "none";
    recentBox.innerHTML = "";
    return;
  }
  recentBox.style.display = "block";
  if (last.type === "route") {
    const rInfo = routesIndex.find((r) => r.no === String(last.hat));
    const label = rInfo ? rInfo.name : String(last.name || "Kayıtlı hat");
    recentBox.innerHTML = `
      <div class="quick-label">Son Baktığınız</div>
      <button type="button" class="recent-card" data-recent-route="${escapeHtml(last.hat)}" data-recent-dir="${escapeHtml(last.yon || "0")}">
        <div>
          <div class="recent-card-title">Hat ${escapeHtml(last.hat)}</div>
          <div class="recent-card-sub">${escapeHtml(label)}</div>
        </div>
        <span aria-hidden="true">→</span>
      </button>
    `;
  } else {
    recentBox.innerHTML = `
      <div class="quick-label">Son Baktığınız</div>
      <button type="button" class="recent-card" data-recent-stop="${escapeHtml(last.durak)}">
        <div>
          <div class="recent-card-title">Durak #${escapeHtml(last.durak)}</div>
          <div class="recent-card-sub">${escapeHtml(last.name || "Durak varış ekranı")}</div>
        </div>
        <span aria-hidden="true">→</span>
      </button>
    `;
  }
}

function updateFavControls() {
  if (currentRoute) {
    favBtn.disabled = false;
    const on = isFavItem("route", currentRoute.no);
    favBtn.classList.toggle("is-fav", on);
    const lbl = on ? `Hat ${currentRoute.no} favorilerden çıkar` : `Hat ${currentRoute.no} favorilere ekle`;
    favBtn.title = lbl;
    favBtn.setAttribute("aria-label", lbl);
  } else if (stopView) {
    favBtn.disabled = false;
    const on = isFavItem("stop", stopView.stopId);
    favBtn.classList.toggle("is-fav", on);
    const lbl = on ? `Durak ${stopView.stopId} favorilerden çıkar` : `Durak ${stopView.stopId} favorilere ekle`;
    favBtn.title = lbl;
    favBtn.setAttribute("aria-label", lbl);
  } else {
    favBtn.disabled = true;
    favBtn.classList.remove("is-fav");
  }

  if (currentRoute && selectedStopIdx !== null) {
    const s = currentRoute.dirs[currentDir]?.stops?.[selectedStopIdx];
    if (s) {
      const stopId = String(s[0]);
      const onStop = isFavItem("stop", stopId);
      etaFavStopBtn.classList.toggle("is-fav", onStop);
      const sLbl = onStop ? `Durak ${stopId} favorilerden çıkar` : `Durak ${stopId} favorilere ekle`;
      etaFavStopBtn.title = sLbl;
      etaFavStopBtn.setAttribute("aria-label", sLbl);
    }
  }
}

function renderFavStrip() {
  const favs = loadFavItems();
  if (!favs.length) {
    favStrip.style.display = "none";
    favStrip.innerHTML = "";
    return;
  }
  favStrip.style.display = "flex";
  const curRouteNo = currentRoute ? String(currentRoute.no) : "";
  const curStopId = stopView
    ? String(stopView.stopId)
    : (currentRoute && selectedStopIdx !== null
        ? String(currentRoute.dirs[currentDir]?.stops?.[selectedStopIdx]?.[0] || "")
        : "");

  favStrip.innerHTML = favs
    .map((f) => {
      const isStop = f.type === "stop";
      const isActive = isStop ? f.id === curStopId && Boolean(stopView) : f.id === curRouteNo;
      const safeId = escapeHtml(f.id);
      const safeName = escapeHtml(f.name || (isStop ? `Durak ${f.id}` : `Hat ${f.id}`));
      const prefix = isStop ? "D·" : "";
      const delLabel = isStop ? `Durak ${safeId} favorilerden sil` : `Hat ${safeId} favorilerden sil`;
      return `
        <span class="fav-pill ${isStop ? "is-stop-fav" : ""} ${isActive ? "active" : ""}">
          <button type="button" class="fav-open" data-fav-type="${isStop ? "stop" : "route"}" data-fav-id="${safeId}" title="${safeName}">
            <span>${prefix}${safeId}</span>
          </button>
          <button type="button" class="fav-del" data-del-type="${isStop ? "stop" : "route"}" data-del-id="${safeId}" title="${delLabel}" aria-label="${delLabel}">&times;</button>
        </span>
      `;
    })
    .join("");
}

favBtn.addEventListener("click", () => {
  if (currentRoute) {
    toggleFavItem("route", currentRoute.no, currentRoute.name);
  } else if (stopView) {
    const sName = (stopNames && stopNames[stopView.stopId]) || `Durak ${stopView.stopId}`;
    toggleFavItem("stop", stopView.stopId, sName);
  }
});

etaFavStopBtn.addEventListener("click", () => {
  if (!currentRoute || selectedStopIdx === null) return;
  const s = currentRoute.dirs[currentDir]?.stops?.[selectedStopIdx];
  if (!s) return;
  toggleFavItem("stop", String(s[0]), String(s[1] || ""));
});

favStrip.addEventListener("click", (e) => {
  const del = e.target.closest(".fav-del");
  if (del) {
    e.stopPropagation();
    const t = del.dataset.delType;
    const id = del.dataset.delId;
    saveFavItems(loadFavItems().filter((f) => !(f.type === t && f.id === id)));
    updateFavControls();
    renderFavStrip();
    return;
  }
  const openBtn = e.target.closest(".fav-open");
  if (openBtn) {
    if (openBtn.dataset.favType === "stop") selectStopCode(openBtn.dataset.favId);
    else selectRoute(openBtn.dataset.favId);
  }
});
renderFavStrip();

// ====== KONUMUM & EN YAKIN DURAK (Hat seçili değilken tüm 11.894 durak içinde en yakını açar!) ======
function drawUserLocation(lat, lon, accuracyM) {
  userLocLayer.clearLayers();
  const accent = routeAccentHex();
  if (accuracyM && accuracyM < 1500) {
    L.circle([lat, lon], {
      radius: accuracyM,
      color: accent,
      weight: 1,
      fillColor: accent,
      fillOpacity: 0.10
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

async function selectGlobalNearestStop(lat, lon) {
  setStatus("En yakın durak aranıyor...", "idle");
  const [coords] = await Promise.all([
    ensureStopCoordsLoaded(),
    ensureStopsLoaded(),
    ensureStopRoutesLoaded()
  ]);
  let bestId = null;
  let bestDistM = Infinity;
  for (const [sid, pair] of Object.entries(coords || {})) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const d = haversineM(lat, lon, pair[0], pair[1]);
    if (d < bestDistM) {
      bestDistM = d;
      bestId = sid;
    }
  }
  if (!bestId) {
    map.setView([lat, lon], 15);
    setStatus("Yakın durak verisi alınamadı", "err");
    return;
  }
  await selectStopCode(bestId, bestDistM);
}

locateBtn.addEventListener("click", () => {
  if (!navigator.geolocation) return setStatus("Konum desteklenmiyor", "err");
  if (!window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
    return setStatus("GPS için HTTPS gerekir", "err");
  }
  locateBtn.disabled = true;
  locateBtn.classList.add("is-locating");
  setStatus("Konum alınıyor...", "idle");
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      locateBtn.disabled = false;
      locateBtn.classList.remove("is-locating");
      const { latitude: lat, longitude: lon, accuracy } = pos.coords;
      userCoords = { lat, lon, accuracy };
      drawUserLocation(lat, lon, accuracy);
      if (currentRoute) selectNearestStopOnCurrentDir(lat, lon);
      else await selectGlobalNearestStop(lat, lon);
    },
    (err) => {
      locateBtn.disabled = false;
      locateBtn.classList.remove("is-locating");
      setStatus(err.code === 1 ? "Konum izni verilmedi" : "Konum alınamadı", "err");
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 20000 }
  );
});

// ====== YARDIMCI BİÇİMLENDİRME ======
function isHubStop(stopId) {
  if (!stopRoutesMap) return false;
  const list = stopRoutesMap[String(stopId)] || [];
  return new Set(list.map((e) => e.split(":")[0])).size >= MODEL.hubMinRoutes;
}

function isOutOfService(bus) {
  if (bus.staleSec >= MODEL.ghostSec) return true;
  const total = shapeCumDist[shapeCumDist.length - 1] || 0;
  const atTerminal = bus.distM < MODEL.terminalM || bus.distM > total - MODEL.terminalM;
  if (!bus.confirmedMove && atTerminal && bus.observedAgeSec >= 45) return true;
  if (!bus.isStale) return false;
  return atTerminal;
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

// 1. Açılışta YALNIZCA routes_index.json yüklenir (~11 KB gzip)
fetch("data/routes_index.json")
  .then((r) => r.json())
  .then((data) => {
    routesIndex = Array.isArray(data) ? data : [];
    renderRecentBox();
    if (!currentRoute && !stopView) setStatus(`${routesIndex.length} hat hazır`, "idle");
    const params = new URLSearchParams(location.search);
    const initialDurak = params.get("durak");
    const initialHat = params.get("hat");
    if (initialDurak && /^\d{5}$/.test(initialDurak.trim())) {
      selectStopCode(initialDurak.trim());
    } else if (initialHat) {
      const match = routesIndex.find((r) => r.no.toLowerCase() === initialHat.trim().toLowerCase());
      if (match) selectRoute(match.no, params.get("yon"));
    }
  })
  .catch(() => setStatus("Veri indeksi yüklenemedi", "err"));

// 2. Arama Kutusu (WCAG Combobox + Klavye Navigasyonu + Lazy Durak Arama)
function closeSuggestions() {
  sugBox.style.display = "none";
  activeSugIndex = -1;
  searchInput.setAttribute("aria-expanded", "false");
  searchInput.removeAttribute("aria-activedescendant");
}

function syncActiveSuggestion() {
  const opts = [...sugBox.querySelectorAll(".sug-item")];
  opts.forEach((el, idx) => {
    const active = idx === activeSugIndex;
    el.classList.toggle("is-active", active);
    el.setAttribute("aria-selected", active ? "true" : "false");
    if (active) {
      searchInput.setAttribute("aria-activedescendant", el.id);
      el.scrollIntoView({ block: "nearest" });
    }
  });
  if (activeSugIndex < 0) searchInput.removeAttribute("aria-activedescendant");
}

function renderSuggestions(query) {
  const q = query.trim().toLocaleLowerCase("tr-TR");
  clearSearch.style.display = q ? "inline-flex" : "none";
  const list = q
    ? routesIndex.filter((r) => r.no.toLowerCase().startsWith(q) || r.name.toLocaleLowerCase("tr-TR").includes(q)).slice(0, 25)
    : routesIndex.slice(0, 25);

  let stopIds = [];
  if (/^\d{2,5}$/.test(q)) {
    if (!stopNames) {
      ensureStopsLoaded().then(() => {
        if (document.activeElement === searchInput) renderSuggestions(searchInput.value);
      });
    } else if (q.length >= 3) {
      stopIds = Object.keys(stopNames).filter((id) => id.startsWith(q)).slice(0, 25);
    }
  }

  let optIdx = 0;
  const html = list
    .map((r) => {
      const idAttr = `sug-opt-${optIdx++}`;
      return `<button type="button" role="option" aria-selected="false" id="${idAttr}" class="sug-item" data-no="${escapeHtml(r.no)}"><span class="sug-no">${escapeHtml(r.no)}</span><span class="sug-name">${escapeHtml(r.name)}</span></button>`;
    })
    .concat(
      stopIds.map((id) => {
        const idAttr = `sug-opt-${optIdx++}`;
        return `<button type="button" role="option" aria-selected="false" id="${idAttr}" class="sug-item" data-stop="${escapeHtml(id)}"><span class="sug-no is-stop">${escapeHtml(id)}</span><span class="sug-name">${escapeHtml(stopNames[id])} · Durak</span></button>`;
      })
    )
    .join("");

  sugBox.innerHTML = html;
  activeSugIndex = -1;
  const hasItems = Boolean(html);
  sugBox.style.display = hasItems ? "block" : "none";
  searchInput.setAttribute("aria-expanded", hasItems ? "true" : "false");
  searchInput.removeAttribute("aria-activedescendant");
}

// ====== DURAK GÖRÜNÜMÜ ======
async function selectStopCode(stopId, walkDistM = null) {
  const safeStopId = String(stopId).trim();
  const session = coordinator.beginView(`stop:${safeStopId}`);
  activeViewSeq = session.seq;

  closeSuggestions();
  searchInput.value = safeStopId;
  clearSearch.style.display = "inline-flex";
  searchInput.blur();
  resetRouteView(false);
  clearIdle();

  routePlaque.textContent = safeStopId;
  routePlaque.classList.remove("has-route");
  routePlaque.classList.add("has-stop");

  const view = (stopView = {
    stopId: safeStopId,
    seq: session.seq,
    lines: [],
    lat: null,
    lon: null,
    rows: [],
    focusBus: null,
    walkDistM
  });

  panelBody.innerHTML = `<div class="welcome-state"><div class="welcome-title">Durak #${escapeHtml(safeStopId)}</div><div class="welcome-desc">Durak ve hat verileri yükleniyor...</div></div>`;

  await Promise.all([ensureStopsLoaded(), ensureStopRoutesLoaded()]);
  if (!coordinator.isCurrentView(session.seq) || stopView !== view) return;

  const title = (stopNames && stopNames[safeStopId]) || "Durak";
  saveLastState({ type: "stop", durak: safeStopId, name: title });
  updateFavControls();
  renderFavStrip();

  try {
    const nextUrl = new URL(location.href);
    nextUrl.searchParams.delete("hat");
    nextUrl.searchParams.delete("yon");
    nextUrl.searchParams.set("durak", safeStopId);
    history.replaceState(null, "", nextUrl);
  } catch {}

  const entries = (stopRoutesMap && stopRoutesMap[safeStopId]) || [];
  const uniqueRouteNos = [...new Set(entries.map((e) => e.split(":")[0]))];
  const routePayloads = new Map();

  await Promise.all(
    uniqueRouteNos.map(async (rno) => {
      const { signal, cleanup } = coordinator.createScopedSignal(session.signal, CLIENT_TIMEOUT_MS);
      try {
        const obj = await fetchRouteJson(rno, signal);
        routePayloads.set(rno, obj);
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
  if (view.walkDistM === null && userCoords) {
    view.walkDistM = haversineM(userCoords.lat, userCoords.lon, view.lat, view.lon);
  }
  L.circleMarker([view.lat, view.lon], { radius: 14, color: "#d92d20", weight: 2.5, fillColor: "#d92d20", fillOpacity: 0.16 }).addTo(selectedStopLayer);
  L.circleMarker([view.lat, view.lon], { radius: 6.5, color: "#ffffff", weight: 2, fillColor: "#d92d20", fillOpacity: 1 })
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
  const retryAfter = Number(res.headers.get("Retry-After")) || 0;
  let json = null;
  try {
    json = await res.json();
  } catch {
    const err = new Error("Geçersiz yanıt");
    err.status = res.status;
    throw err;
  }
  if (!res.ok || !Array.isArray(json)) {
    const err = new Error(json?.HataMesaj || `HTTP ${res.status}`);
    err.status = res.status;
    err.retryAfter = retryAfter;
    throw err;
  }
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
  const firstSeen = mem?.firstSeen || now;
  const moved = Boolean(mem && (Math.abs(mem.lat - lat) >= 0.00005 || Math.abs(mem.lon - lon) >= 0.00005));
  const confirmedMove = Boolean(mem?.confirmedMove || moved);
  const lastMoved = !mem ? now : (moved ? now : mem.lastMoved);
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
    firstSeen,
    lastMoved,
    lastSeen: now,
    confirmedMove,
    distM: match ? match.distM : null,
    lineKey: match ? match.lineKey : null,
    moveBearingDeg,
    runningKmh,
    history: hist
  });

  const staleSec = Math.round((now - lastMoved) / 1000);
  const observedAgeSec = Math.round((now - firstSeen) / 1000);
  if (staleSec >= MODEL.ghostSec) return null;
  const isStale = staleSec >= MODEL.staleSec;
  if (match && match.distM < MODEL.terminalM && (isStale || (!confirmedMove && observedAgeSec >= 45))) return null;

  const stopsLeft = Number(item.KalanDurakSayisi) || 0;
  const base = {
    key,
    id,
    rno,
    lat,
    lon,
    speedKmh: runningKmh,
    staleSec,
    isStale,
    confirmedMove,
    stopsLeft,
    name: String(item.HatAdi || ""),
    live: false
  };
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

function handlePollFailure(err) {
  if (!navigator.onLine) {
    showNetBanner("Çevrimdışı görünüyorsunuz · Son bilinen konumlar korunuyor, bağlantı gelince otomatik yenilenecek.", true);
    if (!lastLiveSuccessMs) setStatus("Çevrimdışı", "err");
    else refreshLiveStatusTicker();
    return;
  }
  if (err?.status === 429) {
    const waitSec = Math.min(60, Math.max(10, Number(err.retryAfter) || 15));
    nextRetryAllowedAt = Date.now() + waitSec * 1000;
    showNetBanner(`Veri servisi şu an yoğun · Son bilinen araç konumları korunuyor (${waitSec} sn içinde yenilenecek).`, false);
  } else {
    showNetBanner("Geçici bağlantı gecikmesi · Son bilinen araç konumları korunuyor, otomatik yeniden denenecek.", false);
  }
  if (!lastLiveSuccessMs) setStatus("Bağlantı gecikmesi", "err");
  else refreshLiveStatusTicker();
}

async function updateStopView(signal, seq) {
  const view = stopView;
  if (!view || document.hidden || !coordinator.isCurrentView(seq) || view.seq !== seq) return;
  if (Date.now() < nextRetryAllowedAt) return;

  let items;
  try {
    items = await fetchStopBuses(view.stopId, signal);
  } catch (err) {
    if (signal.aborted || !coordinator.isCurrentView(seq) || stopView !== view) return;
    handlePollFailure(err);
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
  markLiveSuccess(rows.length);
}

function renderStopBuses(view) {
  const seen = new Set();
  for (const r of view.rows) {
    seen.add(r.key);
    const popup = `<b>Hat ${escapeHtml(r.rno)}</b> · Araç #${escapeHtml(r.id)}<br>${Number(r.stopsLeft) || 0} durak kaldı`;
    const entry = busMarkers.get(r.key);
    if (entry) {
      updateBusMarkerInPlace(entry, r.rno, r.bearing, r.isStale);
      entry.marker.setPopupContent(popup);
      animateMarker(entry, r.lat, r.lon, 1100);
    } else {
      busMarkers.set(r.key, createBusMarkerEntry(r.lat, r.lon, r.rno, r.bearing, r.isStale, popup));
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
      const atStop = r.line ? (r.remM < 35 && !r.isStale) : (r.stopsLeft === 0 && !r.isStale);
      const veryNear = r.line ? (r.remM < 120 && !atStop) : false;
      const source = !r.line ? "durak sayısından tahmin" : r.live ? "canlı trafik" : "yaklaşık";
      const dist = r.line ? `${formatDist(r.remM)} · ` : "";
      const valText = atStop ? "Durakta" : veryNear ? "Yakın" : `${Math.max(1, Math.round(r.etaSec / 60))}<small>dk</small>`;
      const arrText = atStop ? "Şimdi" : veryNear ? "Durağa yaklaşıyor" : formatClockAfter(r.etaSec);
      return `
        <button type="button" class="eta-item stop-bus" data-key="${escapeHtml(r.key)}">
          <div class="eta-item-top">
            <div>
              <div class="line-head"><span class="line-badge">${escapeHtml(r.rno)}</span><span class="line-name">${escapeHtml(r.name)}</span></div>
              <div class="eta-bus-dist">${dist}${Number(r.stopsLeft) || 0} durak kaldı · ${source}</div>
            </div>
            <div class="eta-time-box">
              <div class="eta-val">${valText}</div>
              <div class="eta-arr">${arrText}</div>
            </div>
          </div>
          ${r.isStale ? `<div class="eta-stale">${r.staleSec >= 60 ? `${Math.floor(r.staleSec / 60)} dk` : `${r.staleSec} sn`} konum değişmedi · tahmin belirsiz</div>` : ""}
        </button>`;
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
        <button type="button" class="eta-item wait-line" data-rno="${escapeHtml(l.rno)}" data-dir="${escapeHtml(l.dir)}" data-stop-id="${escapeHtml(view.stopId)}">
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
        </button>`
    )
    .join("");

  const walkInfo = Number.isFinite(view.walkDistM)
    ? ` · Konumunuza ${formatDist(view.walkDistM)} (~${Math.max(1, Math.round((view.walkDistM * 1.25) / 75))} dk yürüme)`
    : "";

  const empty = failed
    ? `<div class="sched-empty">Canlı veri alınamadı, otomatik yeniden denenecek.</div>`
    : `<div class="sched-empty">Bu durağa yaklaşan aktif araç görünmüyor.</div>`;
  const scroll = panelScroll.scrollTop;
  panelBody.innerHTML = `
    <div class="welcome-state">
      <div class="welcome-title">${escapeHtml((stopNames && stopNames[view.stopId]) || "Durak")}</div>
      <div class="welcome-desc">Durak kodu ${escapeHtml(view.stopId)}${escapeHtml(walkInfo)}</div>
      <div class="quick-label">Yaklaşan otobüsler</div>
      ${items || empty}
      ${waiting.length ? `<div class="quick-label" style="margin-top:12px">${failed ? "Planlı kalkışlar" : "Yaklaşan aracı olmayan hatlar"} (${waiting.length})</div>${waitingHtml}` : ""}
    </div>`;
  panelScroll.scrollTop = scroll;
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
  routePlaque.classList.remove("has-route", "has-stop");
  updateFavControls();
  renderFavStrip();
  setStatus("Durak seçildi", "idle");
}

function pickSuggestion(item) {
  closeSuggestions();
  if (item.dataset.stop) selectStopCode(item.dataset.stop);
  else selectRoute(item.dataset.no);
}

searchInput.addEventListener("keydown", (e) => {
  const opts = [...sugBox.querySelectorAll(".sug-item")];
  if (e.key === "Escape") {
    if (sugBox.style.display === "block") {
      e.preventDefault();
      closeSuggestions();
    }
    return;
  }
  if (e.key === "ArrowDown" && opts.length) {
    e.preventDefault();
    if (sugBox.style.display !== "block") sugBox.style.display = "block";
    activeSugIndex = (activeSugIndex + 1) % opts.length;
    syncActiveSuggestion();
    return;
  }
  if (e.key === "ArrowUp" && opts.length) {
    e.preventDefault();
    if (sugBox.style.display !== "block") sugBox.style.display = "block";
    activeSugIndex = activeSugIndex <= 0 ? opts.length - 1 : activeSugIndex - 1;
    syncActiveSuggestion();
    return;
  }
  if (e.key !== "Enter") return;
  if (activeSugIndex >= 0 && opts[activeSugIndex]) {
    e.preventDefault();
    searchInput.blur();
    pickSuggestion(opts[activeSugIndex]);
    return;
  }
  const q = searchInput.value.trim();
  const item = (q ? sugBox.querySelector(`[data-stop="${CSS.escape(q)}"]`) : null) || opts[0];
  if (item && q) {
    e.preventDefault();
    searchInput.blur();
    pickSuggestion(item);
  }
});

searchInput.addEventListener("input", (e) => {
  if (window.innerWidth <= 768 && sheetState === 2) setSheetState(1);
  renderSuggestions(e.target.value);
});
searchInput.addEventListener("focus", (e) => {
  if (window.innerWidth <= 768 && sheetState !== 1) setSheetState(1);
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
  if (!e.target.closest(".search-box")) closeSuggestions();
});
sugBox.addEventListener("click", (e) => {
  const item = e.target.closest(".sug-item");
  if (item) pickSuggestion(item);
});

// 3. Hat Seçimi (viewSeq yarış korumalı + routeJsonCache tekilleştirmeli)
async function selectRoute(hatNo, preferredDir = null, preserveStopId = null) {
  const cleanNo = String(hatNo || "").trim();
  const session = coordinator.beginView(`route:${cleanNo}`);
  activeViewSeq = session.seq;

  closeSuggestions();
  stopView = null;
  clearTransientVehicleState();
  selectedStopIdx = null;
  etaDrawer.style.display = "none";
  routeLayer.clearLayers();
  approachLayer.clearLayers();
  stopLayer.clearLayers();
  selectedStopLayer.clearLayers();
  routePlaque.classList.remove("has-stop");

  setStatus(`Hat ${cleanNo} yükleniyor...`, "idle");

  let loadedRoute;
  const { signal, cleanup } = coordinator.createScopedSignal(session.signal, CLIENT_TIMEOUT_MS);
  try {
    loadedRoute = await fetchRouteJson(cleanNo, signal);
  } catch {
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

  saveLastState({ type: "route", hat: currentRoute.no, yon: currentDir, name: currentRoute.name });

  try {
    const nextUrl = new URL(location.href);
    nextUrl.searchParams.delete("durak");
    nextUrl.searchParams.set("hat", currentRoute.no);
    nextUrl.searchParams.set("yon", currentDir);
    history.replaceState(null, "", nextUrl);
  } catch {}

  updateFavControls();
  renderFavStrip();
  renderDirSegment(dirKeys);
  drawDirection(!userCoords && !preserveStopId);
  renderTimeline();
  panelScroll.scrollTop = 0;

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
      const isAct = d === currentDir;
      return `
        <button type="button" role="tab" aria-selected="${isAct ? "true" : "false"}" class="dir-tab ${isAct ? "active" : ""}" data-dir="${safeDir}" title="${safeTitle}">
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

  saveLastState({ type: "route", hat: currentRoute.no, yon: currentDir, name: currentRoute.name });

  try {
    const nextUrl = new URL(location.href);
    nextUrl.searchParams.set("yon", currentDir);
    history.replaceState(null, "", nextUrl);
  } catch {}

  renderDirSegment(Object.keys(currentRoute.dirs).sort());
  drawDirection(false);
  renderTimeline();
  panelScroll.scrollTop = 0;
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

// 4. Harita Güzergâh & Durak Çizimi (Geniş dokunma halkası ile tek elle kolay seçim)
function drawDirection(fitBounds) {
  routeLayer.clearLayers();
  approachLayer.clearLayers();
  stopLayer.clearLayers();
  selectedStopLayer.clearLayers();
  const dirData = currentRoute.dirs[currentDir];
  if (!dirData) return;

  shapeCumDist = buildCumDist(dirData.shape);
  stopDistList = computeStopDistances(dirData.stops, dirData.shape, shapeCumDist);

  const lineHex = routeAccentHex();
  const stopFillBg = isDarkTheme ? "#182024" : "#ffffff";

  L.polyline(dirData.shape, { color: lineHex, weight: 7, opacity: isDarkTheme ? 0.24 : 0.18 }).addTo(routeLayer);
  const poly = L.polyline(dirData.shape, { color: lineHex, weight: 3.6, opacity: isDarkTheme ? 0.90 : 0.82 }).addTo(routeLayer);

  dirData.stops.forEach((s, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === dirData.stops.length - 1;
    // Görünmez 18px yarıçaplı (36px çap) dokunma halkası
    L.circleMarker([s[2], s[3]], {
      radius: 18,
      stroke: false,
      fillColor: "#000000",
      fillOpacity: 0.001
    })
      .on("click", () => selectStop(idx, true))
      .bindTooltip(`${idx + 1}. ${escapeHtml(s[1])}`, { direction: "top" })
      .addTo(stopLayer);

    L.circleMarker([s[2], s[3]], {
      radius: isFirst || isLast ? 6.5 : 4.5,
      color: isFirst ? "#0e9f6e" : isLast ? "#ef4444" : lineHex,
      weight: 2,
      fillColor: isFirst ? "#10b981" : isLast ? "#d92d20" : stopFillBg,
      fillOpacity: 1,
      interactive: false
    }).addTo(stopLayer);
  });

  if (fitBounds && dirData.shape.length) {
    const isMobile = window.innerWidth <= 768;
    map.fitBounds(poly.getBounds(), {
      paddingTopLeft: isMobile ? [24, 74] : [424, 66],
      paddingBottomRight: isMobile ? [68, Math.round(window.innerHeight * 0.54)] : [72, 44]
    });
  }
}

// 5. Dikey Durak Şeması (Tam innerHTML yıkımı yerine yerinde DOM diff/patch + <button> semantiği)
function formatTimelineBusSpeed(b) {
  if (b.isStale) return "Sabit";
  if (b.speedKmh) return `${Math.round(b.speedKmh)} km/sa`;
  return b.confirmedMove ? "Hareketli" : "Konum izleniyor";
}

function createTimelineBusNode(b) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "tl-bus-gap";
  btn.dataset.busId = String(b.id);
  btn.dataset.busLat = String(Number(b.lat));
  btn.dataset.busLon = String(Number(b.lon));
  btn.innerHTML = `
    <div class="tl-bus-dot" aria-hidden="true">
      <svg class="ico" style="width:10px;height:10px;stroke-width:2.2" viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="14" rx="2"/><path d="M4 11h16M8 17v2m8-2v2"/></svg>
    </div>
    <div class="tl-bus-text">
      <span class="tl-bus-id-lbl"></span>
      <span class="tl-bus-speed"></span>
    </div>
  `;
  btn.querySelector(".tl-bus-id-lbl").textContent = `Araç #${b.id}`;
  btn.querySelector(".tl-bus-speed").textContent = formatTimelineBusSpeed(b);
  return btn;
}

function patchTimelineBusNode(btn, b) {
  btn.dataset.busLat = String(Number(b.lat));
  btn.dataset.busLon = String(Number(b.lon));
  const idLbl = btn.querySelector(".tl-bus-id-lbl");
  const spLbl = btn.querySelector(".tl-bus-speed");
  const nextIdText = `Araç #${b.id}`;
  const nextSpText = formatTimelineBusSpeed(b);
  if (idLbl && idLbl.textContent !== nextIdText) idLbl.textContent = nextIdText;
  if (spLbl && spLbl.textContent !== nextSpText) spLbl.textContent = nextSpText;
}

function renderTimeline() {
  const dirData = currentRoute?.dirs?.[currentDir];
  if (!dirData) return;

  const stops = dirData.stops;
  const totalKm = (shapeCumDist[shapeCumDist.length - 1] || 0) / 1000;
  const routeKey = `${currentRoute.no}:${currentDir}:${stops.length}`;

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

  let headerEl = panelBody.querySelector(".timeline-header");
  let listEl = panelBody.querySelector(".timeline-list");

  // Yalnızca hat veya yön değiştiğinde durak iskeletini kur; aynı hat/yön güncellemelerinde yerinde yama uygula
  if (!headerEl || !listEl || listEl.dataset.routeKey !== routeKey) {
    let html = `
      <div class="timeline-header">
        <span class="tl-hdr-summary">${stops.length} Durak · ${totalKm.toFixed(1)} km</span>
        <span class="tl-hdr-origin">${escapeHtml(dirData.from)}</span>
      </div>
      <div class="timeline-list" data-route-key="${escapeHtml(routeKey)}">
    `;
    stops.forEach((s, idx) => {
      const cls = [
        "tl-stop",
        idx === 0 ? "is-origin" : "",
        idx === stops.length - 1 ? "is-dest" : "",
        idx === selectedStopIdx ? "is-selected" : ""
      ].filter(Boolean).join(" ");
      const kmPos = ((stopDistList[idx] || 0) / 1000).toFixed(1);
      html += `
        <button type="button" class="${cls}" data-stop-idx="${idx}" aria-pressed="${idx === selectedStopIdx ? "true" : "false"}">
          <div class="tl-axis" aria-hidden="true"><div class="tl-node"></div></div>
          <div class="tl-info">
            <div class="tl-name">${escapeHtml(s[1])}</div>
            <div class="tl-meta">${idx + 1}. durak · ${kmPos} km</div>
          </div>
        </button>
      `;
    });
    html += `</div>`;
    panelBody.innerHTML = html;
    listEl = panelBody.querySelector(".timeline-list");
  } else {
    const sumSpan = headerEl.querySelector(".tl-hdr-summary");
    const origSpan = headerEl.querySelector(".tl-hdr-origin");
    const nextSummary = `${stops.length} Durak · ${totalKm.toFixed(1)} km`;
    if (sumSpan && sumSpan.textContent !== nextSummary) sumSpan.textContent = nextSummary;
    if (origSpan && origSpan.textContent !== dirData.from) origSpan.textContent = dirData.from;
  }

  if (!listEl) return;

  // Mevcut .tl-bus-gap düğümlerini busId bazında indeksle, yeniden kullan veya sil
  const existingBusNodes = new Map();
  for (const el of [...listEl.querySelectorAll(".tl-bus-gap")]) {
    const bid = el.dataset.busId;
    if (bid && !existingBusNodes.has(bid)) existingBusNodes.set(bid, el);
    else el.remove();
  }

  const usedBusIds = new Set();
  const stopEls = listEl.querySelectorAll(".tl-stop");
  stopEls.forEach((stopEl, idx) => {
    const isSel = idx === selectedStopIdx;
    stopEl.classList.toggle("is-selected", isSel);
    stopEl.setAttribute("aria-pressed", isSel ? "true" : "false");

    const busesHere = busesBeforeStop.get(idx) || [];
    for (const b of busesHere) {
      const bid = String(b.id);
      usedBusIds.add(bid);
      let busNode = existingBusNodes.get(bid);
      if (busNode) {
        patchTimelineBusNode(busNode, b);
      } else {
        busNode = createTimelineBusNode(b);
      }
      if (busNode.nextElementSibling !== stopEl) {
        listEl.insertBefore(busNode, stopEl);
      }
    }
  });

  for (const [bid, el] of existingBusNodes.entries()) {
    if (!usedBusIds.has(bid)) el.remove();
  }
}

panelBody.addEventListener("click", (e) => {
  const recentRoute = e.target.closest("[data-recent-route]");
  if (recentRoute) {
    selectRoute(recentRoute.dataset.recentRoute, recentRoute.dataset.recentDir);
    return;
  }
  const recentStop = e.target.closest("[data-recent-stop]");
  if (recentStop) {
    selectStopCode(recentStop.dataset.recentStop);
    return;
  }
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
        paddingTopLeft: mobile ? [32, 84] : [sidebar.getBoundingClientRect().right + 40, 84],
        paddingBottomRight: mobile ? [72, window.innerHeight - sidebar.getBoundingClientRect().top + 30] : [72, 60],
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

function selectStop(idx, scrollToTop = false) {
  const dirData = currentRoute?.dirs?.[currentDir];
  if (!dirData || !dirData.stops[idx]) return;
  selectedStopIdx = idx;

  const s = dirData.stops[idx];
  selectedStopLayer.clearLayers();
  L.circleMarker([s[2], s[3]], {
    radius: 13,
    color: "#d92d20",
    weight: 2.5,
    fillColor: "#d92d20",
    fillOpacity: 0.16
  }).addTo(selectedStopLayer);
  L.circleMarker([s[2], s[3]], {
    radius: 5.5,
    color: "#ffffff",
    weight: 2,
    fillColor: "#d92d20",
    fillOpacity: 1
  }).addTo(selectedStopLayer);

  etaTitle.textContent = `${s[1]} (${idx + 1}. durak)`;
  if (userCoords) {
    const dWalk = haversineM(userCoords.lat, userCoords.lon, s[2], s[3]);
    const walkMin = Math.max(1, Math.round((dWalk * 1.25) / 75));
    etaSub.textContent = `Durak #${s[0]} · Konumunuza ${formatDist(dWalk)} (~${walkMin} dk yürüme)`;
  } else {
    etaSub.textContent = `Durak kodu: ${s[0]}`;
  }

  etaDrawer.style.display = "block";
  updateFavControls();
  renderTimeline();

  if (scrollToTop) {
    panelScroll.scrollTop = 0;
  }
  updateEtaPanel(true, coordinator.getActiveViewSignal(), activeViewSeq);
}

// 6. Akıcı Otobüs İkonu Güncelleme (setIcon DOM yıkımı olmadan yerinde açı ve sınıf güncellemesi)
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

function unwrapBearing(prevDeg, targetDeg) {
  const next = Number.isFinite(Number(targetDeg)) ? Number(targetDeg) : 0;
  if (!Number.isFinite(prevDeg)) return next;
  const delta = ((((next - prevDeg) % 360) + 540) % 360) - 180;
  return prevDeg + delta;
}

function createBusMarkerEntry(lat, lon, routeNo, bearingDeg, isStale, popupHtml) {
  const initDeg = Math.round(Number(bearingDeg) || 0);
  const icon = makeBusIcon(routeNo, initDeg, isStale);
  const marker = L.marker([lat, lon], { icon, zIndexOffset: 500 })
    .bindPopup(popupHtml, popupOptions())
    .addTo(busLayer);
  return {
    marker,
    lat,
    lon,
    bearingDeg: initDeg,
    routeNo: String(routeNo),
    isStale: Boolean(isStale),
    animId: null
  };
}

function updateBusMarkerInPlace(entry, routeNo, bearingDeg, isStale) {
  const nextDeg = unwrapBearing(entry.bearingDeg, bearingDeg);
  entry.bearingDeg = nextDeg;
  entry.isStale = Boolean(isStale);
  const nextRouteNo = String(routeNo);
  const el = entry.marker.getElement();
  if (!el) return;
  const wrap = el.querySelector(".bus-wrap");
  if (wrap) wrap.classList.toggle("stale", entry.isStale);
  const ring = el.querySelector(".bus-arrow-ring");
  if (ring) ring.style.transform = `rotate(${Math.round(nextDeg)}deg)`;
  if (entry.routeNo !== nextRouteNo) {
    entry.routeNo = nextRouteNo;
    const badge = el.querySelector(".bus-marker");
    if (badge) badge.textContent = nextRouteNo;
  }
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

// 7. Ardışık Polling (Slow 3G öz-iptalsiz + 429/Offline marker koruyucu)
function startPolling(seq = activeViewSeq) {
  clearIdle();
  if (document.hidden || !currentRoute || !coordinator.isCurrentView(seq)) return;
  coordinator.startSequentialPoll(seq, REFRESH_MS, (signal, tickSeq) => fetchLiveBuses(signal, tickSeq));
}

async function fetchLiveBuses(signal, seq) {
  if (!currentRoute || document.hidden || !coordinator.isCurrentView(seq)) return;
  if (Date.now() < nextRetryAllowedAt) return;

  const routeSnap = currentRoute;
  const dirSnap = currentDir;
  const dirData = routeSnap.dirs[dirSnap];
  if (!dirData) return;

  try {
    const res = await fetch(`${WORKER_BASE}/?hat=${encodeURIComponent(routeSnap.no)}`, { signal });
    const retryAfter = Number(res.headers.get("Retry-After")) || 0;
    let json = null;
    try {
      json = await res.json();
    } catch {
      const err = new Error("Geçersiz yanıt");
      err.status = res.status;
      throw err;
    }
    if (!res.ok || json?.HataVarMi) {
      const err = new Error(json?.HataMesaj || `HTTP ${res.status}`);
      err.status = res.status;
      err.retryAfter = retryAfter;
      throw err;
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
      const prevMem = busMemory.get(bus.id);
      const firstSeen = prevMem?.firstSeen || now;
      const moved = Boolean(prevMem && (Math.abs(prevMem.lat - bus.lat) >= 0.00005 || Math.abs(prevMem.lon - bus.lon) >= 0.00005));
      const confirmedMove = Boolean(prevMem?.confirmedMove || moved);
      const lastMoved = !prevMem ? now : (moved ? now : prevMem.lastMoved);

      const hist = (prevMem?.history || []).filter((h) => now - h.t <= 120000);
      hist.push({ t: now, distM: bus.distM });

      if (isRetrogradeMotion(hist)) {
        busMemory.set(bus.id, {
          lat: bus.lat,
          lon: bus.lon,
          firstSeen,
          lastMoved,
          lastSeen: now,
          confirmedMove,
          distM: bus.distM,
          moveBearingDeg: bus.moveBearingDeg,
          history: hist,
          runningKmh: null
        });
        continue;
      }

      const trend = estimateRunningSpeed(hist, { stopDists: stopDistList });
      const runningKmh = trend
        ? (prevMem?.runningKmh ? prevMem.runningKmh * 0.35 + trend.runningKmh * 0.65 : trend.runningKmh)
        : (prevMem?.runningKmh && now - lastMoved < MODEL.staleSec * 1000 ? prevMem.runningKmh : null);

      busMemory.set(bus.id, {
        lat: bus.lat,
        lon: bus.lon,
        firstSeen,
        lastMoved,
        lastSeen: now,
        confirmedMove,
        distM: bus.distM,
        moveBearingDeg: bus.moveBearingDeg,
        history: hist,
        runningKmh
      });

      const staleSec = Math.round((now - lastMoved) / 1000);
      const observedAgeSec = Math.round((now - firstSeen) / 1000);
      const isStale = staleSec >= MODEL.staleSec;
      const bearing = computeShapeBearing(bus.distM, dirData.shape, shapeCumDist);

      acceptedBuses.push({
        ...bus,
        runningKmh,
        speedKmh: runningKmh,
        speedSamples: trend?.sampleCount || 0,
        speedSpanSec: trend?.spanSec || 0,
        staleSec,
        observedAgeSec,
        confirmedMove,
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
      const speedText = bus.speedKmh
        ? `${Math.round(bus.speedKmh)} km/sa`
        : (bus.confirmedMove ? "Ölçülüyor" : "Konum izleniyor");
      const popupHtml =
        `<b>Hat ${escapeHtml(routeSnap.no)}</b> · Araç #${escapeHtml(bus.id)}<br>` +
        `Hız: <b>${escapeHtml(speedText)}</b> · ${(bus.distM / 1000).toFixed(1)}. km` +
        (bus.isStale ? `<br>${Math.round(bus.staleSec / 60)} dk'dır sabit` : "");

      if (busMarkers.has(bus.id)) {
        const entry = busMarkers.get(bus.id);
        updateBusMarkerInPlace(entry, routeSnap.no, bus.bearing, bus.isStale);
        entry.marker.setPopupContent(popupHtml);
        animateMarker(entry, bus.lat, bus.lon, 1100);
      } else {
        busMarkers.set(bus.id, createBusMarkerEntry(bus.lat, bus.lon, routeSnap.no, bus.bearing, bus.isStale, popupHtml));
      }
    }

    markLiveSuccess(acceptedBuses.length);

    renderTimeline();
    if (selectedStopIdx !== null) {
      await updateEtaPanel(false, signal, seq);
    }
  } catch (err) {
    if (signal?.aborted || !coordinator.isCurrentView(seq)) return;
    handlePollFailure(err);
  }
}

// 8. Şerit Kilitli TomTom Canlı Trafik & Dwell Time ETA
function hasFreshTrafficCache(busId, stopIdx, busDistM) {
  const cached = trafficCache.get(`${currentRoute.no}_${currentDir}_${busId}_${stopIdx}`);
  return Boolean(cached && Date.now() - cached.ts < TRAFFIC_CACHE_MS && Math.abs(cached.distM - busDistM) < 250);
}

async function getRouteLockedTraffic(bus, stopIdx, stopDistM, line = null, parentSignal = null) {
  const dirData = line ? line.dirData : currentRoute?.dirs?.[currentDir];
  if (!dirData || !navigator.onLine) return { enabled: false };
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
  if (!stopRoutesMap) return "";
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
        ${others.map((o) => `<button type="button" class="other-chip" data-rno="${escapeHtml(o.rno)}" data-dir="${escapeHtml(o.dir)}" data-stop-id="${escapeHtml(stopId)}">${escapeHtml(o.rno)}</button>`).join("")}
      </div>
    </div>
  `;
}

async function updateEtaPanel(showSkeleton = false, parentSignal = null, viewSeq = activeViewSeq) {
  const dirData = currentRoute?.dirs?.[currentDir];
  if (!dirData || selectedStopIdx === null || !coordinator.isCurrentView(viewSeq)) return;

  const reqSeq = ++etaReqSeq;
  if (!stopRoutesMap) {
    await ensureStopRoutesLoaded();
    if (reqSeq !== etaReqSeq || !coordinator.isCurrentView(viewSeq) || parentSignal?.aborted) return;
  }

  const stopInfo = dirData.stops[selectedStopIdx];
  if (!stopInfo) return;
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
        <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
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
              : `<span class="leg-item"><span class="leg-dot" style="background:var(--green-dot)"></span>Trafik akıcı</span>`)
          : r.mode === "gps"
            ? `<span class="leg-item"><span class="leg-dot" style="background:var(--navy)"></span>Son GPS hareketi</span>`
            : r.mode === "pace"
              ? `<span class="leg-item"><span class="leg-dot" style="background:var(--navy)"></span>Son trafik hızı</span>`
              : `<span class="leg-item"><span class="leg-dot" style="background:var(--navy)"></span>Genel ortalama hız</span>`;

        const dwellText = r.dwell.count === 0
          ? ""
          : `<span class="leg-item"><span class="leg-dot" style="background:#64748b"></span>Duraklama +${r.dwellMin >= 1 ? `${r.dwellMin} dk` : `${r.dwell.totalDwellSec} sn`}</span>`;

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
