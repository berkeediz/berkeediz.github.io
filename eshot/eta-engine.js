// Baseline geometri, tarife ve hız yardımcıları (ADIM 2 modüler ayrıştırma; algoritmik iyileştirmeler ADIM 3'te uygulanır)

export const MODEL = {
  dwellSec: { hub: { peak: 28, off: 18 }, stop: { peak: 16, off: 10 } },
  fallbackKmh: { peak: 18, off: 26 },
  tomtomFactor: { bus: 1.04, car: 1.12 },
  avgStopGapM: 400,
  hubMinRoutes: 6,
  staleSec: 180,
  ghostSec: 900,
  terminalM: 150,
  bunchRatio: 0.25,
  bunchMaxMin: 5
};

export const HOLIDAYS = new Set([
  "2027-01-01", "2027-03-09", "2027-03-10", "2027-03-11", "2027-04-23", "2027-05-01",
  "2027-05-16", "2027-05-17", "2027-05-18", "2027-05-19", "2027-07-15", "2027-08-30", "2027-10-29"
]);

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

export function projectOntoShape(lat, lon, shape, cum, minSegIdx = 0) {
  if (!shape || shape.length < 2) return { errM: 0, distM: 0, segIdx: 0 };
  const latScale = 111320;
  const lonScale = 111320 * Math.cos((lat * Math.PI) / 180);
  const px = lon * lonScale, py = lat * latScale;
  let bestErr = Infinity, bestDist = 0, bestSeg = minSegIdx;

  for (let i = minSegIdx; i < shape.length - 1; i++) {
    const x1 = shape[i][1] * lonScale, y1 = shape[i][0] * latScale;
    const x2 = shape[i + 1][1] * lonScale, y2 = shape[i + 1][0] * latScale;
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const err = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    if (err < bestErr) {
      bestErr = err; bestSeg = i;
      bestDist = cum[i] + t * (cum[i + 1] - cum[i]);
    }
  }
  return { errM: bestErr, distM: bestDist, segIdx: bestSeg };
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

export function isHoliday(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return HOLIDAYS.has(`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`);
}

export function scheduleFor(sched, date) {
  const d = date.getDay();
  const key = isHoliday(date) || d === 0 ? "sun" : d === 6 ? "sat" : "wd";
  return sched[key] || sched.wd || [];
}

export function getPlannedHeadwayMin(sched, now = new Date()) {
  if (!sched) return null;
  const mins = [...new Set(scheduleFor(sched, now))]
    .map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)))
    .sort((a, b) => a - b);
  if (mins.length < 2) return null;
  const cur = now.getHours() * 60 + now.getMinutes();
  let i = mins.findIndex((m) => m > cur);
  if (i === -1) i = mins.length - 1;
  i = Math.max(1, i);
  return mins[i] - mins[i - 1];
}

export function getNextPlannedDeparture(sched, now = new Date()) {
  if (!sched) return null;
  const todayList = scheduleFor(sched, now);
  const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const nextToday = todayList.find((t) => t > hhmm);
  if (nextToday) return { time: nextToday, tomorrow: false };

  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const tomorrowList = scheduleFor(sched, tomorrow);
  if (tomorrowList.length) return { time: tomorrowList[0], tomorrow: true };
  return null;
}

export function parseCoord(val) {
  if (val === null || val === undefined) return NaN;
  return parseFloat(String(val).replace(",", "."));
}

export function apiYonToGtfsDir(apiYon, invertApiYon = true) {
  const y = Number(apiYon);
  return invertApiYon ? (y === 1 ? "0" : "1") : String(y);
}

export function isPeakHour(now = new Date()) {
  const day = now.getDay();
  const h = now.getHours() + now.getMinutes() / 60;
  return !isHoliday(now) && day >= 1 && day <= 5 && ((h >= 7.25 && h <= 9.75) || (h >= 16.75 && h <= 19.75));
}

export function computeBearing(lat1, lon1, lat2, lon2) {
  const dLon = (lon2 - lon1) * Math.cos((lat1 * Math.PI) / 180);
  return (Math.atan2(dLon, lat2 - lat1) * 180) / Math.PI;
}

export function estimateRouteSpeed(history) {
  if (!history || history.length < 3) return null;
  const samples = history.slice(-10);
  const spanSec = (samples[samples.length - 1].t - samples[0].t) / 1000;
  if (spanSec < 20) return null;

  const t0 = samples[0].t;
  const points = samples.map((p) => ({ x: (p.t - t0) / 1000, y: p.distM }));
  const meanX = points.reduce((sum, p) => sum + p.x, 0) / points.length;
  const meanY = points.reduce((sum, p) => sum + p.y, 0) / points.length;
  const denom = points.reduce((sum, p) => sum + Math.pow(p.x - meanX, 2), 0);
  if (!denom) return null;
  const slopeMps = points.reduce((sum, p) => sum + (p.x - meanX) * (p.y - meanY), 0) / denom;
  const speedKmh = slopeMps * 3.6;
  if (!Number.isFinite(speedKmh) || speedKmh < 2 || speedKmh > 65) return null;
  return { speedKmh, sampleCount: samples.length, spanSec };
}
