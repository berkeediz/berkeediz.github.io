// ESHOT ETA ve güzergâh izdüşüm motoru (saf fonksiyonlar, DOM'dan bağımsız; Node birim testleriyle doğrulanır).
//
// Zaman kuralları:
//  - Türkiye kalıcı UTC+3 kullanır (DST yok); tüm takvim/saat hesapları cihaz saat diliminden bağımsız olarak
//    Europe/Istanbul üzerinden yapılır.
//  - Tarife "servis günü" mantığıyla okunur: 04:00'ten önceki saatler (örn. "00:10") bir önceki servis gününün
//    devamıdır (gece seferleri). Böylece 23:30 → 00:10 aralığı 40 dk'dır, 350 dk değil.
//
// Hız kuralı: ETA'da seyir hızı (duraklamalar HARİÇ) + ayrı hesaplanan duraklama süresi toplanır.
// Ticari hız (duraklamalar dahil) üzerine duraklama eklemek süreyi iki kez sayar.

export const MODEL = {
  dwellSec: { hub: { peak: 28, off: 18 }, stop: { peak: 16, off: 10 } },
  // Ticari hız (duraklamalar DAHİL): yalnızca eski/belgelenmiş referans; ETA'da kullanılmaz.
  fallbackKmh: { peak: 18, off: 26 },
  // Seyir hızı (duraklamalar HARİÇ). 400 m durak aralığı ve 16/10 sn duraklama varsayımıyla ticari hızdan türetilmiştir:
  // 400 / (18/3.6) = 80 sn = 400/v + 16 → v ≈ 22,5 km/sa; 400 / (26/3.6) = 55,4 sn = 400/v + 10 → v ≈ 31,5 km/sa.
  // Saha kalibrasyonu yapılmamıştır.
  fallbackRunningKmh: { peak: 22.5, off: 31.5 },
  tomtomFactor: { bus: 1.04, car: 1.12 },
  avgStopGapM: 400,
  hubMinRoutes: 6,
  staleSec: 180,
  ghostSec: 900,
  terminalM: 150,
  bunchRatio: 0.25,
  bunchMaxMin: 5,
  dwellDetect: { maxMps: 0.6, nearStopM: 40 },
  maxHeadwayMin: 180
};

// Tam gün resmi tatiller (arife yarım günleri dahil değil). Her yıl güncellenmeli.
export const HOLIDAYS = new Set([
  // 2026
  "2026-01-01", "2026-03-20", "2026-03-21", "2026-03-22", "2026-04-23", "2026-05-01", "2026-05-19",
  "2026-05-27", "2026-05-28", "2026-05-29", "2026-05-30", "2026-07-15", "2026-08-30", "2026-10-29",
  // 2027
  "2027-01-01", "2027-03-09", "2027-03-10", "2027-03-11", "2027-04-23", "2027-05-01",
  "2027-05-16", "2027-05-17", "2027-05-18", "2027-05-19", "2027-07-15", "2027-08-30", "2027-10-29"
]);

const IST_OFFSET_MS = 3 * 3600 * 1000;
const SERVICE_DAY_START_MIN = 4 * 60;
const pad2 = (n) => String(n).padStart(2, "0");
const dateKey = (y, m, d) => `${y}-${pad2(m)}-${pad2(d)}`;

// ---------- Geometri ----------

export function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function buildCumDist(shape) {
  const cum = [0];
  for (let i = 1; i < shape.length; i++) {
    cum.push(cum[i - 1] + haversineM(shape[i - 1][0], shape[i - 1][1], shape[i][0], shape[i][1]));
  }
  return cum;
}

function angularDiffDeg(a, b) {
  const d = Math.abs(((a - b) % 360 + 540) % 360 - 180);
  return d;
}

const HEADING_PENALTY_M = 60;
const HEADING_TOLERANCE_DEG = 100;

// Aracı güzergâha izdüşür. opts verilirse süreklilik (prevDistM) ve ilerleme yönü (moveBearingDeg) kullanılır:
// ring / ortak koridorlu güzergâhlarda birkaç metrelik GPS sapması aracı karşı kola sıçratmaz.
export function projectOntoShape(lat, lon, shape, cum, minSegIdx = 0, opts = null) {
  if (!shape || shape.length < 2) return { errM: 0, distM: 0, segIdx: 0 };
  const latScale = 111320;
  const lonScale = 111320 * Math.cos((lat * Math.PI) / 180);
  const px = lon * lonScale, py = lat * latScale;

  const prevDistM = opts && Number.isFinite(opts.prevDistM) ? opts.prevDistM : null;
  const moveBearing = opts && Number.isFinite(opts.moveBearingDeg) ? opts.moveBearingDeg : null;
  const back = opts?.windowBackM ?? 120;
  const fwd = opts?.windowForwardM ?? 1500;
  const constrained = Boolean(opts) && (prevDistM !== null || moveBearing !== null);

  let global = null;
  let guided = null;

  for (let i = minSegIdx; i < shape.length - 1; i++) {
    const x1 = shape[i][1] * lonScale, y1 = shape[i][0] * latScale;
    const x2 = shape[i + 1][1] * lonScale, y2 = shape[i + 1][0] * latScale;
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const err = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    const dist = cum[i] + t * (cum[i + 1] - cum[i]);

    if (!global || err < global.errM) global = { errM: err, distM: dist, segIdx: i };
    if (!constrained) continue;

    if (prevDistM !== null && (dist < prevDistM - back || dist > prevDistM + fwd)) continue;
    let score = err;
    if (moveBearing !== null && len2 > 0) {
      const segBearing = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
      if (angularDiffDeg(segBearing, moveBearing) > HEADING_TOLERANCE_DEG) score += HEADING_PENALTY_M;
    }
    if (!guided || score < guided.score) guided = { score, errM: err, distM: dist, segIdx: i };
  }

  if (guided && global && guided.errM <= global.errM + 120) {
    return { errM: guided.errM, distM: guided.distM, segIdx: guided.segIdx };
  }
  return global || { errM: 0, distM: 0, segIdx: minSegIdx };
}

export function computeStopDistances(stops, shape, cum) {
  const res = [];
  let prevSeg = 0, prevDist = 0;
  for (const s of stops) {
    let p = projectOntoShape(s[2], s[3], shape, cum, Math.max(0, prevSeg - 2));
    if (p.errM > 150) {
      const full = projectOntoShape(s[2], s[3], shape, cum, 0);
      if (full.distM >= prevDist - 50) p = full;
    }
    const distM = Math.max(prevDist, p.distM);
    res.push(distM);
    prevSeg = p.segIdx; prevDist = distM;
  }
  return res;
}

export function sampleShapePointAt(targetDistM, shape, cum) {
  if (targetDistM <= 0) return shape[0];
  for (let i = 0; i < cum.length - 1; i++) {
    if (cum[i + 1] >= targetDistM) {
      const segLen = cum[i + 1] - cum[i];
      const t = segLen > 0 ? (targetDistM - cum[i]) / segLen : 0;
      return [
        shape[i][0] + t * (shape[i + 1][0] - shape[i][0]),
        shape[i][1] + t * (shape[i + 1][1] - shape[i][1])
      ];
    }
  }
  return shape[shape.length - 1];
}

export function computeShapeBearing(distM, shape, cum) {
  if (!shape || shape.length < 2) return 0;
  const total = cum[cum.length - 1] || 0;
  const d1 = Math.max(0, Math.min(total - 20, distM));
  const d2 = Math.min(total, d1 + 45);
  const p1 = sampleShapePointAt(d1, shape, cum);
  const p2 = sampleShapePointAt(d2, shape, cum);
  const dx = (p2[1] - p1[1]) * Math.cos((p1[0] * Math.PI) / 180);
  const dy = p2[0] - p1[0];
  if (Math.abs(dx) < 1e-8 && Math.abs(dy) < 1e-8) return 0;
  return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
}

export function sliceShape(startDistM, endDistM, shape, cum) {
  if (endDistM <= startDistM) return [];
  const pts = [sampleShapePointAt(startDistM, shape, cum)];
  for (let i = 0; i < cum.length; i++) {
    if (cum[i] > startDistM && cum[i] < endDistM) pts.push(shape[i]);
  }
  pts.push(sampleShapePointAt(endDistM, shape, cum));
  return pts;
}

export function computeBearing(lat1, lon1, lat2, lon2) {
  const dLon = (lon2 - lon1) * Math.cos((lat1 * Math.PI) / 180);
  return ((Math.atan2(dLon, lat2 - lat1) * 180) / Math.PI + 360) % 360;
}

export function parseCoord(val) {
  if (val === null || val === undefined) return NaN;
  return parseFloat(String(val).replace(",", "."));
}

// ---------- Yön eşleme ----------

export function apiYonToGtfsDir(apiYon, invertApiYon = true) {
  const y = Number(apiYon);
  return invertApiYon ? (y === 1 ? "0" : "1") : String(y);
}

// API yönü, seçili güzergâh yönüyle eşleşiyor mu? Tek yönlü hatlar dahil her hatta uygulanır;
// yalnızca başlangıç-bitiş arası ≤ 400 m olan dairesel hatlarda yön belirsiz olduğundan her iki değer kabul edilir.
export function matchesRouteDirection(apiYon, dirKey, dirs, invertApiYon = true) {
  const keys = Object.keys(dirs || {});
  if (!keys.includes(String(dirKey))) return false;
  if (keys.length === 1) {
    const stops = dirs[keys[0]]?.stops || [];
    if (stops.length >= 2) {
      const a = stops[0], b = stops[stops.length - 1];
      if (haversineM(a[2], a[3], b[2], b[3]) <= 400) return true;
    }
  }
  return apiYonToGtfsDir(apiYon, invertApiYon) === String(dirKey);
}

// Art arda en az 3 örnekte güzergâh boyunca geriye giden araç (ters yön / depoya dönüş).
export function isRetrogradeMotion(history) {
  if (!history || history.length < 3) return false;
  const s = history.slice(-6);
  const spanSec = (s[s.length - 1].t - s[0].t) / 1000;
  if (spanSec < 15) return false;
  const net = s[s.length - 1].distM - s[0].distM;
  if (net > -60) return false;
  for (let i = 1; i < s.length; i++) {
    if (s[i].distM - s[i - 1].distM > 8) return false;
  }
  return true;
}

// ---------- Hız ve ETA ----------

// Son GPS örneklerinden seyir hızı (km/sa). Durak yakınında duran aralıklar (duraklama) zaman ekseninden çıkarılır,
// böylece sonuç duraklamasız seyir hızıdır; duraklama ETA'ya ayrıca eklenir.
export function estimateRunningSpeed(history, { stopDists = [] } = {}) {
  if (!history || history.length < 3) return null;
  const samples = history.slice(-10);
  const spanSec = (samples[samples.length - 1].t - samples[0].t) / 1000;
  if (spanSec < 20) return null;

  const nearStop = (d) => stopDists.some((sd) => Math.abs(sd - d) <= MODEL.dwellDetect.nearStopM);
  const pts = [{ x: 0, y: samples[0].distM }];
  let adj = 0;
  let dwellSec = 0;
  for (let i = 1; i < samples.length; i++) {
    const dt = (samples[i].t - samples[i - 1].t) / 1000;
    const dd = samples[i].distM - samples[i - 1].distM;
    if (dt <= 0) continue;
    const isDwell = Math.abs(dd) / dt < MODEL.dwellDetect.maxMps && nearStop(samples[i - 1].distM);
    if (isDwell) dwellSec += dt;
    else adj += dt;
    pts.push({ x: adj, y: samples[i].distM });
  }
  if (pts.length < 3 || adj < 15) return null;

  const meanX = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const meanY = pts.reduce((s, p) => s + p.y, 0) / pts.length;
  const denom = pts.reduce((s, p) => s + (p.x - meanX) ** 2, 0);
  if (!denom) return null;
  const slopeMps = pts.reduce((s, p) => s + (p.x - meanX) * (p.y - meanY), 0) / denom;
  const runningKmh = slopeMps * 3.6;
  if (!Number.isFinite(runningKmh) || runningKmh < 2 || runningKmh > 80) return null;
  return { runningKmh, sampleCount: samples.length, spanSec, dwellSec };
}

// Bir aracın durağa varış süresi: seyir süresi + duraklama. Bileşenler toplamı her zaman totalSec'e eşittir.
export function computeBusStopEta({
  remM, dwell, traffic, busRunningKmh, speedSamples = 0, isStale = false,
  corridorRunningKmh = null, paceSecPerM = null, peak = false
}) {
  const dwellSec = dwell?.totalDwellSec || 0;

  if (traffic?.enabled && traffic.travelTimeSec != null) {
    const factor = traffic.vehicleMode === "bus" ? MODEL.tomtomFactor.bus : MODEL.tomtomFactor.car;
    const liveDriveSec = traffic.travelTimeSec * factor;
    const delaySec = Math.min(liveDriveSec, Math.max(0, (traffic.trafficDelaySec || 0) * factor));
    return { mode: "live", baseDriveSec: liveDriveSec - delaySec, delaySec, liveDriveSec, totalSec: liveDriveSec + dwellSec };
  }

  let baseDriveSec;
  let mode;
  if (busRunningKmh && !isStale && speedSamples >= 3) {
    const eff = busRunningKmh * 0.75 + (corridorRunningKmh || busRunningKmh) * 0.25;
    baseDriveSec = remM / (eff / 3.6);
    mode = "gps";
  } else if (paceSecPerM !== null && paceSecPerM !== undefined) {
    baseDriveSec = remM * paceSecPerM;
    mode = "pace";
  } else {
    const eff = corridorRunningKmh || (peak ? MODEL.fallbackRunningKmh.peak : MODEL.fallbackRunningKmh.off);
    baseDriveSec = remM / (eff / 3.6);
    mode = "probe";
  }
  return { mode, baseDriveSec, delaySec: 0, liveDriveSec: baseDriveSec, totalSec: baseDriveSec + dwellSec };
}

// Güzergâh bilgisi olmayan araç: kalan durak sayısından kaba tahmin (seyir + duraklama ayrı sayılır).
export function estimateEtaFromStopsLeft(stopsLeft, peak) {
  const runKmh = peak ? MODEL.fallbackRunningKmh.peak : MODEL.fallbackRunningKmh.off;
  const dwell = peak ? MODEL.dwellSec.stop.peak : MODEL.dwellSec.stop.off;
  return Math.max(1, stopsLeft) * (MODEL.avgStopGapM / (runKmh / 3.6) + dwell);
}

// ETA tutarlılığı: aynı araç için ilerideki durağa, gerideki duraktan daha erken varış gösterilmez.
// Kısıt yalnızca AYNI anlık görüntü (snapshotId) içindeki duraklar arasında uygulanır; yeni anlık görüntüde
// önceki ölçümler atılır, böylece taze canlı trafik tahmini bayat veriyle aşağı kırpılmaz.
export function createEtaConsistencyTracker({ paceTtlMs = 180000, arrivalTtlMs = 60000 } = {}) {
  const pace = new Map();
  const arrivals = new Map();

  return {
    rememberPace(key, driveSec, remM, now = Date.now()) {
      if (remM > 300) pace.set(key, { ts: now, secPerM: driveSec / remM });
    },
    recentPace(key, now = Date.now()) {
      const p = pace.get(key);
      return p && now - p.ts < paceTtlMs ? p.secPerM : null;
    },
    consistentEta(key, snapshotId, stopDistM, etaSec, live, now = Date.now()) {
      let rec = arrivals.get(key);
      if (!rec || rec.snapshotId !== snapshotId) rec = { snapshotId, ts: now, list: [] };
      const list = rec.list.filter((e) => Math.abs(e.dist - stopDistM) > 1);
      let at = now + etaSec * 1000;
      for (const e of list) {
        if (live && !e.live) continue;
        if (e.dist < stopDistM) at = Math.max(at, e.at);
        else at = Math.min(at, e.at);
      }
      list.push({ dist: stopDistM, at, live });
      rec.list = list;
      rec.ts = now;
      arrivals.set(key, rec);
      return Math.max(0, (at - now) / 1000);
    },
    prune(now = Date.now()) {
      for (const [k, v] of pace) if (now - v.ts >= paceTtlMs) pace.delete(k);
      for (const [k, v] of arrivals) if (now - v.ts >= arrivalTtlMs) arrivals.delete(k);
    },
    clear() {
      pace.clear();
      arrivals.clear();
    },
    sizes() {
      return { pace: pace.size, arrivals: arrivals.size };
    }
  };
}

// ---------- Zaman (Europe/Istanbul, servis günü) ----------

export function istanbulParts(date = new Date()) {
  const d = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    dow: d.getUTCDay(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes()
  };
}

function shiftDay(y, m, d, delta) {
  const t = new Date(Date.UTC(y, m - 1, d + delta));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), dow: t.getUTCDay() };
}

function dayTypeFor(y, m, d, dow) {
  if (HOLIDAYS.has(dateKey(y, m, d)) || dow === 0) return "sun";
  return dow === 6 ? "sat" : "wd";
}

// Servis günü: 00:00–03:59 bir önceki günün devamıdır; serviceMin 1440'ı aşabilir.
export function serviceContext(date = new Date()) {
  const p = istanbulParts(date);
  if (p.minutes < SERVICE_DAY_START_MIN) {
    return { ...shiftDay(p.y, p.m, p.d, -1), serviceMin: p.minutes + 1440 };
  }
  return { y: p.y, m: p.m, d: p.d, dow: p.dow, serviceMin: p.minutes };
}

export function isHoliday(date) {
  const p = istanbulParts(date);
  return HOLIDAYS.has(dateKey(p.y, p.m, p.d));
}

export function scheduleFor(sched, date, serviceDay = false) {
  const ctx = serviceDay ? serviceContext(date) : istanbulParts(date);
  return (sched && (sched[dayTypeFor(ctx.y, ctx.m, ctx.d, ctx.dow)] || sched.wd)) || [];
}

export function isPeakHour(now = new Date()) {
  const p = istanbulParts(now);
  const h = p.minutes / 60;
  return !HOLIDAYS.has(dateKey(p.y, p.m, p.d)) && p.dow >= 1 && p.dow <= 5 &&
    ((h >= 7.25 && h <= 9.75) || (h >= 16.75 && h <= 19.75));
}

function dayEntries(sched, day, offsetMin) {
  const list = (sched && (sched[dayTypeFor(day.y, day.m, day.d, day.dow)] || sched.wd)) || [];
  const seen = new Set();
  const out = [];
  for (const t of list) {
    if (typeof t !== "string" || t.length < 5) continue;
    let sm = Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
    if (sm < SERVICE_DAY_START_MIN) sm += 1440;
    sm += offsetMin;
    if (seen.has(sm)) continue;
    seen.add(sm);
    out.push({ sm, time: t });
  }
  return out.sort((a, b) => a.sm - b.sm);
}

// Şu anki planlı sefer aralığı (dk). Gece servis boşluğunda (> maxHeadwayMin) null döner.
export function getPlannedHeadwayMin(sched, now = new Date()) {
  if (!sched) return null;
  const ctx = serviceContext(now);
  const timeline = [
    ...dayEntries(sched, shiftDay(ctx.y, ctx.m, ctx.d, -1), -1440),
    ...dayEntries(sched, ctx, 0),
    ...dayEntries(sched, shiftDay(ctx.y, ctx.m, ctx.d, 1), 1440)
  ].sort((a, b) => a.sm - b.sm);

  let prev = null;
  let next = null;
  for (const e of timeline) {
    if (e.sm <= ctx.serviceMin) prev = e;
    else { next = e; break; }
  }
  if (!prev || !next) return null;
  const gap = next.sm - prev.sm;
  return gap > 0 && gap <= MODEL.maxHeadwayMin ? gap : null;
}

// Sonraki planlı kalkış. tomorrow yalnızca kalkış takvimde sonraki güne düşüyor VE bu gecenin
// devamı (04:00'e kadar) değilse doğrudur.
export function getNextPlannedDeparture(sched, now = new Date()) {
  if (!sched) return null;
  const ctx = serviceContext(now);
  const today = dayEntries(sched, ctx, 0);
  const tomorrow = dayEntries(sched, shiftDay(ctx.y, ctx.m, ctx.d, 1), 1440);
  const pick = today.find((e) => e.sm > ctx.serviceMin) || tomorrow[0] || null;
  if (!pick) return null;
  const nowCalDay = ctx.serviceMin >= 1440 ? 1 : 0;
  const depCalDay = Math.floor(pick.sm / 1440);
  const isTonightContinuation = pick.sm % 1440 < SERVICE_DAY_START_MIN;
  return { time: pick.time, tomorrow: depCalDay > nowCalDay && !isTonightContinuation };
}
