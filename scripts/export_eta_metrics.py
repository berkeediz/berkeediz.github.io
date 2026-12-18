#!/usr/bin/env python3
"""Export research-grade ESHOT ETA validation metrics from eta_validation.db.

Only GPS-crossing matches marked gt_method='fix_v2' are included. The crossing
time is interpolated between consecutive observed coordinate fixes; it is not
a door-sensor timestamp and must be described as an estimated stop-line crossing.
"""
from __future__ import annotations

import argparse
import json
import math
import sqlite3
import statistics
from collections import defaultdict
from datetime import datetime
from pathlib import Path


def finite(value):
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def pct(values, q):
    if not values:
        return None
    ordered = sorted(values)
    pos = (len(ordered) - 1) * q
    lo, hi = math.floor(pos), math.ceil(pos)
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo)


def summarize(rows, prediction_key):
    valid = []
    for row in rows:
        predicted = finite(row.get(prediction_key))
        actual = finite(row.get("actual_sec"))
        if predicted is None or actual is None or actual <= 0:
            continue
        error = predicted - actual
        valid.append((error, abs(error), predicted, actual))

    if not valid:
        return {"n": 0, "mae_sec": None, "rmse_sec": None,
                "mean_error_sec": None, "median_abs_error_sec": None,
                "p90_abs_error_sec": None, "underestimate_pct": None,
                "overestimate_pct": None}

    errors = [x[0] for x in valid]
    abs_errors = [x[1] for x in valid]
    n = len(valid)
    return {
        "n": n,
        "mae_sec": round(statistics.mean(abs_errors), 1),
        "rmse_sec": round(math.sqrt(statistics.mean(e * e for e in errors)), 1),
        "mean_error_sec": round(statistics.mean(errors), 1),
        "median_abs_error_sec": round(statistics.median(abs_errors), 1),
        "p90_abs_error_sec": round(pct(abs_errors, 0.90), 1),
        "underestimate_pct": round(100 * sum(e < 0 for e in errors) / n, 1),
        "overestimate_pct": round(100 * sum(e > 0 for e in errors) / n, 1),
    }


def group_summary(rows, key_fn, prediction_key="eta_model_sec"):
    grouped = defaultdict(list)
    for row in rows:
        grouped[str(key_fn(row))].append(row)
    return [
        {"group": key, **summarize(group, prediction_key)}
        for key, group in sorted(grouped.items())
    ]


def local_iso(ts):
    if ts is None:
        return None
    return datetime.fromtimestamp(ts).astimezone().isoformat(timespec="seconds")


def main():
    parser = argparse.ArgumentParser(description="ESHOT ETA araştırma metriklerini JSON'a aktar")
    parser.add_argument("--db", default="eta_validation.db", help="Saha logger SQLite dosyası")
    parser.add_argument("--output", default="eshot/data/eta_metrics.json", help="Üretilecek JSON dosyası")
    args = parser.parse_args()

    db_path = Path(args.db)
    if not db_path.exists():
        raise SystemExit(f"Veritabanı bulunamadı: {db_path}")

    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    try:
        tables = {r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )}
        if "predictions" not in tables:
            raise SystemExit("Veritabanında predictions tablosu bulunamadı.")
        columns = {r[1] for r in conn.execute("PRAGMA table_info(predictions)")}
        required = {"route_no", "dir_id", "bus_id", "stop_id", "pred_ts",
                    "actual_sec", "eta_model_sec", "eta_static_sec", "matched"}
        missing = sorted(required - columns)
        if missing:
            raise SystemExit("predictions tablosunda eksik sütunlar: " + ", ".join(missing))
        if "gt_method" not in columns:
            raise SystemExit("gt_method sütunu yok. Eski/legacy eşleşmelerin ayrıştırıldığı logger sürümünü kullanın.")

        select_fields = [
            "id", "route_no", "dir_id", "bus_id", "stop_id", "stop_name",
            "pred_ts", "actual_arr_ts", "actual_sec", "eta_model_sec",
            "eta_static_sec", "is_peak", "tt_enabled", "tt_mode",
        ]
        for optional in ("pos_age_sec", "pos_age_exact", "arr_lo_ts", "arr_hi_ts",
                         "fix_gap_sec", "fix_gap_m", "gt_method"):
            if optional in columns:
                select_fields.append(optional)

        query = (
            "SELECT " + ", ".join(select_fields) +
            " FROM predictions WHERE matched=1 AND gt_method='fix_v2' "
            "AND actual_sec > 0 ORDER BY pred_ts"
        )
        rows = [dict(r) for r in conn.execute(query)]

        poll_summary = {"n_polls": 0, "n_errors": 0, "success_pct": None,
                        "latest_poll": None, "by_source": []}
        if "polls" in tables:
            poll_rows = conn.execute(
                "SELECT source, resp_ts, error, n_records FROM polls ORDER BY resp_ts"
            ).fetchall()
            poll_summary["n_polls"] = len(poll_rows)
            poll_summary["n_errors"] = sum(1 for r in poll_rows if r["error"] or r["resp_ts"] is None)
            if poll_rows:
                poll_summary["success_pct"] = round(
                    100 * (len(poll_rows) - poll_summary["n_errors"]) / len(poll_rows), 1
                )
                latest = max((r["resp_ts"] for r in poll_rows if r["resp_ts"] is not None), default=None)
                poll_summary["latest_poll"] = local_iso(latest)
            source_counts = defaultdict(int)
            for r in poll_rows:
                source_counts[r["source"] or "unknown"] += 1
            poll_summary["by_source"] = [
                {"source": k, "n": v} for k, v in sorted(source_counts.items())
            ]

        if rows:
            # Same vehicle-stop arrival can have multiple forecast snapshots. Count
            # these separately as forecasts, and expose distinct arrival events too.
            event_keys = {
                (r["route_no"], r["dir_id"], r["bus_id"], r["stop_id"],
                 round(float(r["actual_arr_ts"] or 0), 1))
                for r in rows
            }
            fix_gaps = [finite(r.get("fix_gap_sec")) for r in rows]
            fix_gaps = [x for x in fix_gaps if x is not None]
            uncertainty = []
            for r in rows:
                lo, hi = finite(r.get("arr_lo_ts")), finite(r.get("arr_hi_ts"))
                if lo is not None and hi is not None and hi >= lo:
                    uncertainty.append(hi - lo)

            modes = []
            for r in rows:
                modes.append("TomTom" if int(r.get("tt_enabled") or 0) == 1 else "GPS hız yedeği")

            lead_buckets = []
            for r in rows:
                lead = finite(r.get("actual_sec"))
                if lead is None:
                    continue
                if lead <= 180:
                    bucket = "0-3 dk"
                elif lead <= 360:
                    bucket = "3-6 dk"
                elif lead <= 600:
                    bucket = "6-10 dk"
                else:
                    bucket = "10 dk üzeri"
                lead_buckets.append((bucket, r))

            lead_grouped = defaultdict(list)
            for bucket, r in lead_buckets:
                lead_grouped[bucket].append(r)
            lead_order = ["0-3 dk", "3-6 dk", "6-10 dk", "10 dk üzeri"]

            overall = summarize(rows, "eta_model_sec")
            overall["arrival_events"] = len(event_keys)
            overall["static_baseline"] = summarize(rows, "eta_static_sec")

            by_route = group_summary(rows, lambda r: r["route_no"])
            by_period = group_summary(rows, lambda r: "Yoğun saat" if int(r.get("is_peak") or 0) else "Yoğun olmayan saat")
            by_method = group_summary(rows, lambda r: "TomTom" if int(r.get("tt_enabled") or 0) == 1 else "GPS hız yedeği")
            by_lead = [
                {"group": bucket, **summarize(lead_grouped[bucket], "eta_model_sec")}
                for bucket in lead_order if lead_grouped[bucket]
            ]
        else:
            overall = summarize([], "eta_model_sec")
            overall["arrival_events"] = 0
            overall["static_baseline"] = summarize([], "eta_static_sec")
            by_route, by_period, by_method, by_lead = [], [], [], []
            fix_gaps, uncertainty = [], []

        payload = {
            "schema_version": 1,
            "status": "ready" if rows else "collecting",
            "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
            "source_db": db_path.name,
            "method_note": (
                "Yalnızca gt_method=fix_v2 eşleşmeleri. Varış zamanı, iki ardışık GPS konum "
                "güncellemesi arasında güzergâh üzerindeki durak geçişinin enterpolasyonudur; "
                "kapı açılma sensörü ölçümü değildir. Aynı araç-durak olayı için birden fazla "
                "tahmin anı ayrı tahmin gözlemi olarak sayılır."
            ),
            "overall": overall,
            "by_route": by_route,
            "by_period": by_period,
            "by_method": by_method,
            "by_lead_time": by_lead,
            "data_quality": {
                **poll_summary,
                "median_fix_gap_sec": round(statistics.median(fix_gaps), 1) if fix_gaps else None,
                "median_crossing_uncertainty_sec": round(statistics.median(uncertainty), 1) if uncertainty else None,
            },
        }

        output = Path(args.output)
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"Yazıldı: {output}")
        print(f"Eşleşen tahmin: {overall['n']} | Ayrı araç-durak varış olayı: {overall['arrival_events']}")
        if overall["n"]:
            print(f"MAE: {overall['mae_sec']:.1f} sn | P90 mutlak hata: {overall['p90_abs_error_sec']:.1f} sn")
        else:
            print("Henüz fix_v2 eşleşmesi yok; panel veri toplanıyor durumunda kalacak.")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
