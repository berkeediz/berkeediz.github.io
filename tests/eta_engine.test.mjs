import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const ROUTES_DIR = path.join(REPO, "eshot/data/routes");

const engine = await import("../eshot/eta-engine.js");

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}\n    -> ${err.message}`);
    failed++;
  }
}

console.log("Running ADIM 3 (Isolated ETA & Route Projection Engine) unit tests...");

// 1. Zero Dwell Double-Counting
await runTest("separates running speed from stop dwell (no double-counted dwell in GPS/probe ETA)", () => {
  assert.equal(typeof engine.estimateRunningSpeed, "function", "Missing estimateRunningSpeed export");
  assert.equal(typeof engine.computeBusStopEta, "function", "Missing computeBusStopEta export");

  // Bus truly cruises at 30 km/h (8.333 m/s) and dwells 16s at an intermediate stop at 200m:
  // 0m -> 200m takes 24s, dwells 16s (t=24..40s), 200m -> 366.7m takes 20s -> total 366.7m in 60s.
  const stopDistList = [0, 200, 400, 566.7];
  const stops = [
    [10001, "S1", 38.42, 27.12],
    [10002, "S2", 38.42, 27.122],
    [10003, "S3", 38.42, 27.124],
    [10004, "S4", 38.42, 27.126]
  ];
  const history = [
    { t: 0, distM: 0 },
    { t: 12000, distM: 100 },
    { t: 24000, distM: 200 },
    { t: 40000, distM: 201 }, // 16s dwell at stop S2 (200m)
    { t: 60000, distM: 366.7 }
  ];

  const trend = engine.estimateRunningSpeed(history, {
    stopDists: stopDistList,
    stops,
    isHubStop: () => false,
    peak: true
  });
  assert.ok(trend, "Expected valid running speed estimate");
  // True running speed is ~30 km/h (not 22 km/h commercial speed!)
  assert.ok(
    trend.runningKmh >= 27.5 && trend.runningKmh <= 32.5,
    `Expected ~30 km/h running speed, got ${trend.runningKmh}`
  );

  // Downstream: bus at 200m predicting arrival at S4 (566.7m, remM = 366.7m, 1 intermediate stop S3 at 400m with 16s peak dwell)
  // Expected total ETA = 366.7 / (30/3.6) + 16 = 44 + 16 = ~60s (NOT ~76s double-counted!)
  const eta = engine.computeBusStopEta({
    remM: 366.7,
    dwell: { totalDwellSec: 16, count: 1 },
    traffic: { enabled: false },
    busRunningKmh: trend.runningKmh,
    speedSamples: trend.sampleCount,
    isStale: false,
    corridorRunningKmh: null,
    paceSecPerM: null,
    peak: true
  });
  assert.ok(
    eta.totalSec >= 55 && eta.totalSec <= 65,
    `Expected ~60s unbiased ETA, got ${eta.totalSec.toFixed(1)}s`
  );

  // Verify live TomTom breakdown arithmetic invariant: baseDriveSec + delaySec === liveDriveSec
  const liveEta = engine.computeBusStopEta({
    remM: 2000,
    dwell: { totalDwellSec: 32, count: 2 },
    traffic: { enabled: true, vehicleMode: "bus", travelTimeSec: 300, noTrafficSec: 200, trafficDelaySec: 60 },
    busRunningKmh: 28,
    speedSamples: 4,
    isStale: false,
    corridorRunningKmh: 28,
    paceSecPerM: null,
    peak: true
  });
  assert.ok(
    Math.abs((liveEta.baseDriveSec + liveEta.delaySec + 32) - liveEta.totalSec) < 0.01,
    "Live ETA components (baseDriveSec + delaySec + dwell) must sum identically to totalSec"
  );
});

// 2. Snapshot-scoped consistentEta + periodic GC
await runTest("consistentEta enforces monotonicity within same snapshotId without clipping fresh traffic across snapshots", () => {
  assert.equal(typeof engine.createEtaConsistencyTracker, "function", "Missing createEtaConsistencyTracker export");
  const tracker = engine.createEtaConsistencyTracker({ paceTtlMs: 180000 });

  // Snapshot #1: Stop A (1000m) = 200s, Stop B (1400m) raw = 170s -> clamped to >= 200s
  const a1 = tracker.consistentEta("800_0_101", 1, 1000, 200, true, 10000);
  const b1 = tracker.consistentEta("800_0_101", 1, 1400, 170, true, 10000);
  assert.equal(a1, 200);
  assert.ok(b1 >= 200, `Downstream stop in same snapshot must be >= 200s, got ${b1}`);

  // Snapshot #2 (10s later, sudden congestion!): Stop A (1000m) now has fresh live TomTom ETA = 310s.
  // Stale Snapshot #1 Stop B (1400m, 200s) MUST NOT clip Snapshot #2 Stop A down!
  const a2 = tracker.consistentEta("800_0_101", 2, 1000, 310, true, 20000);
  assert.equal(a2, 310, `Stale previous snapshot clipped fresh live ETA: got ${a2} instead of 310`);

  // Memory GC test
  tracker.rememberPace("800_0_999", 120, 1000, 1000);
  assert.ok(tracker.recentPace("800_0_999", 50000) !== null);
  tracker.prune(250000);
  assert.equal(tracker.recentPace("800_0_999", 250000), null);
  assert.equal(tracker.sizes().pace, 0);
});

// 3. Continuity & heading-aware projectOntoShape on folded/ring corridors
await runTest("projectOntoShape prevents backward teleportation on overlapping two-way/ring corridors", () => {
  // Outbound East: (38.42000, 27.12000) -> (38.42000, 27.14300) (~2000m)
  // Return West (~11m North): (38.42010, 27.14300) -> (38.42010, 27.12000) (~2000m..4000m)
  const shape = [
    [38.42000, 27.12000],
    [38.42000, 27.13150],
    [38.42000, 27.14300],
    [38.42010, 27.14300],
    [38.42010, 27.13150],
    [38.42010, 27.12000]
  ];
  const cum = engine.buildCumDist(shape);

  // Bus is on the Westbound return leg (prevDistM = 3050m, moving West = 270 deg),
  // GPS drifts slightly South to lat 38.42003 (closer by 4m to Eastbound outbound leg!)
  const proj = engine.projectOntoShape(38.42003, 27.13000, shape, cum, 0, {
    prevDistM: 3050,
    moveBearingDeg: 270
  });

  assert.ok(
    proj.distM > 2900 && proj.distM < 3400,
    `Bus teleported to outbound leg (${proj.distM.toFixed(0)}m) instead of staying on return leg (~3130m)!`
  );
  assert.ok(proj.errM < 25, `Physical lateral error should remain accurate (<25m), got ${proj.errM}`);
});

// 4. 7 Single-Direction Routes opposite-direction leak filter
await runTest("filters out opposite-direction / retrograde vehicles on all 7 single-direction ESHOT routes", () => {
  assert.equal(typeof engine.matchesRouteDirection, "function", "Missing matchesRouteDirection export");

  const singleDirRoutes = ["49", "212", "213", "468", "533", "534", "839"];
  for (const rno of singleDirRoutes) {
    const rObj = JSON.parse(fs.readFileSync(path.join(ROUTES_DIR, `${rno}.json`), "utf8"));
    const dirKeys = Object.keys(rObj.dirs);
    assert.equal(dirKeys.length, 1);
    const onlyDir = dirKeys[0]; // "0" or "1"
    const dirData = rObj.dirs[onlyDir];

    // With INVERT_API_YON = true: apiYon=1 -> "0", apiYon=0 or 2 -> "1"
    const matchingApiYon = onlyDir === "0" ? 1 : 0;
    const oppositeApiYon = onlyDir === "0" ? 0 : 1;

    assert.equal(
      engine.matchesRouteDirection(matchingApiYon, onlyDir, rObj.dirs, true),
      true,
      `Route ${rno} (dir ${onlyDir}) rejected matching Yon=${matchingApiYon}`
    );

    // Non-circular one-way routes (212, 213, 468, 533, 534, 839) MUST reject oppositeApiYon!
    const s0 = dirData.stops[0];
    const sN = dirData.stops[dirData.stops.length - 1];
    const endToEndM = engine.haversineM(s0[2], s0[3], sN[2], sN[3]);
    if (endToEndM > 400) {
      assert.equal(
        engine.matchesRouteDirection(oppositeApiYon, onlyDir, rObj.dirs, true),
        false,
        `One-way route ${rno} (dir ${onlyDir}, span ${Math.round(endToEndM)}m) leaked opposite-direction Yon=${oppositeApiYon}!`
      );
    }
  }

  // Retrograde movement detector test (for ring route 49 or mis-tagged GPS)
  assert.equal(typeof engine.isRetrogradeMotion, "function", "Missing isRetrogradeMotion export");
  assert.equal(
    engine.isRetrogradeMotion([
      { t: 0, distM: 2400 },
      { t: 10000, distM: 2290 },
      { t: 20000, distM: 2170 }
    ]),
    true,
    "Expected consistently decreasing distM (-230m) to be flagged as retrograde"
  );
  assert.equal(
    engine.isRetrogradeMotion([
      { t: 0, distM: 2400 },
      { t: 10000, distM: 2490 },
      { t: 20000, distM: 2580 }
    ]),
    false
  );
});

// 5. 04:00 Service-day cutoff & post-midnight 00:10 headway + Sunday midnight departure
await runTest("handles 04:00 service-day cutoff, post-midnight 00:10 headways (no 350-min bug), and Sunday 00:00 trips", () => {
  const r330 = JSON.parse(fs.readFileSync(path.join(ROUTES_DIR, "330.json"), "utf8"));
  const sched330 = r330.dirs["0"].sched; // wd: ['00:10', '06:00', ..., '23:05', '23:30']

  // Wednesday 23:45 Istanbul (20:45 UTC) -> between 23:30 and 00:10 -> headway = 40 min
  const wed2345 = new Date("2026-12-23T20:45:00Z");
  assert.equal(engine.getPlannedHeadwayMin(sched330, wed2345), 40);

  // Thursday 00:05 Istanbul (Wednesday 21:05 UTC) -> still before 00:10 last trip -> headway = 40 min (NOT 350!)
  const thu0005 = new Date("2026-12-23T21:05:00Z");
  assert.equal(engine.getPlannedHeadwayMin(sched330, thu0005), 40);

  // Thursday 02:30 Istanbul (Wednesday 23:30 UTC) -> overnight off-service gap -> headway = null (NOT 350!)
  const thu0230 = new Date("2026-12-23T23:30:00Z");
  assert.equal(engine.getPlannedHeadwayMin(sched330, thu0230), null);

  // Sunday 23:50 Istanbul (20:50 UTC) on Route 680 dir 0 (sun has '00:00', Monday wd starts at '06:00')
  const r680 = JSON.parse(fs.readFileSync(path.join(ROUTES_DIR, "680.json"), "utf8"));
  const sun2350 = new Date("2026-12-27T20:50:00Z");
  const next680 = engine.getNextPlannedDeparture(r680.dirs["0"].sched, sun2350);
  assert.deepEqual(
    { time: next680?.time, tomorrow: next680?.tomorrow },
    { time: "00:00", tomorrow: false },
    `Expected tonight's 00:00 departure on Sunday 23:50, got ${JSON.stringify(next680)}`
  );
});

// 6. 2026-2027 Turkish official holidays & Europe/Istanbul timezone
await runTest("recognizes 2026 & 2027 official Turkish holidays in Europe/Istanbul timezone", () => {
  // 29 October 2026 (Thursday) 08:30 Istanbul = 05:30 UTC (normally morning peak, but Republic Day!)
  const repDay2026 = new Date("2026-10-29T05:30:00Z");
  assert.equal(engine.isHoliday(repDay2026), true, "2026-10-29 must be recognized as an official holiday");
  assert.equal(engine.isPeakHour(repDay2026), false, "Official holiday must not be treated as weekday peak hour");

  const dummySched = { wd: ["06:00"], sat: ["07:00"], sun: ["08:00"] };
  assert.deepEqual(engine.scheduleFor(dummySched, repDay2026), ["08:00"]);

  // Regular weekday Friday 2026-12-25 08:30 Istanbul = 05:30 UTC
  const regularFriPeak = new Date("2026-12-25T05:30:00Z");
  assert.equal(engine.isHoliday(regularFriPeak), false);
  assert.equal(engine.isPeakHour(regularFriPeak), true);

  // Late night holiday transition: 2026-10-30 00:15 Istanbul (2026-10-29T21:15:00Z) is STILL Oct 29 service night (<04:00)!
  const holidayPostMidnight = new Date("2026-10-29T21:15:00Z");
  assert.deepEqual(
    engine.scheduleFor(dummySched, holidayPostMidnight, true),
    ["08:00"],
    "00:15 after an official holiday belongs to the holiday's 04:00 service day"
  );
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
