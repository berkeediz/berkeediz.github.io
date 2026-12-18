import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
EXPORTER = ROOT / "scripts" / "export_eta_metrics.py"


def build_database(path: Path, with_matches: bool) -> None:
    conn = sqlite3.connect(path)
    conn.execute("""
        CREATE TABLE predictions (
            id INTEGER PRIMARY KEY,
            route_no TEXT, dir_id TEXT, bus_id TEXT, stop_id INTEGER, stop_name TEXT,
            pred_ts REAL, actual_arr_ts REAL, actual_sec REAL,
            eta_model_sec REAL, eta_static_sec REAL, is_peak INTEGER,
            tt_enabled INTEGER, tt_mode TEXT,
            pos_age_sec REAL, pos_age_exact INTEGER,
            arr_lo_ts REAL, arr_hi_ts REAL, fix_gap_sec REAL, fix_gap_m REAL,
            matched INTEGER, gt_method TEXT
        )
    """)
    conn.execute("""
        CREATE TABLE polls (
            poll_id INTEGER PRIMARY KEY, source TEXT, resp_ts REAL, error TEXT, n_records INTEGER
        )
    """)
    if with_matches:
        rows = [
            (1, "330", "0", "B1", 100, "Durak A", 1000, 1600, 600,
             540, 660, 1, 1, "car", 8, 1, 1500, 1510, 20, 150, 1, "fix_v2"),
            (2, "330", "0", "B1", 100, "Durak A", 1120, 1600, 480,
             500, 520, 1, 0, "probe", 12, 1, 1500, 1520, 25, 170, 1, "fix_v2"),
            (3, "330", "0", "B1", 100, "Durak A", 1200, 1600, 400,
             900, 900, 1, 1, "car", 5, 1, 1500, 1510, 20, 150, 1, "legacy"),
        ]
        conn.executemany("""
            INSERT INTO predictions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """, rows)
    conn.executemany(
        "INSERT INTO polls (source,resp_ts,error,n_records) VALUES (?,?,?,?)",
        [("izmir", 1000, None, 3), ("worker", 1015, "timeout", None)],
    )
    conn.commit()
    conn.close()


class ExportEtaMetricsTests(unittest.TestCase):
    def run_export(self, db_path: Path, output_path: Path) -> dict:
        subprocess.run(
            [sys.executable, str(EXPORTER), "--db", str(db_path), "--output", str(output_path)],
            check=True, capture_output=True, text=True,
        )
        return json.loads(output_path.read_text(encoding="utf-8"))

    def test_fix_v2_only_and_error_metrics(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "fixture.db"
            output = Path(tmp) / "metrics.json"
            build_database(db, with_matches=True)
            data = self.run_export(db, output)
            self.assertEqual(data["status"], "ready")
            self.assertEqual(data["overall"]["n"], 2)
            self.assertEqual(data["overall"]["arrival_events"], 1)
            self.assertEqual(data["overall"]["mae_sec"], 40.0)
            self.assertEqual(data["overall"]["mean_error_sec"], -20.0)
            self.assertEqual(data["overall"]["underestimate_pct"], 50.0)
            self.assertEqual(data["overall"]["static_baseline"]["mae_sec"], 50.0)
            self.assertEqual(data["data_quality"]["n_polls"], 2)
            self.assertEqual(data["data_quality"]["success_pct"], 50.0)

    def test_empty_database_returns_collecting_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "empty.db"
            output = Path(tmp) / "metrics.json"
            build_database(db, with_matches=False)
            data = self.run_export(db, output)
            self.assertEqual(data["status"], "collecting")
            self.assertEqual(data["overall"]["n"], 0)
            self.assertIsNone(data["overall"]["mae_sec"])


if __name__ == "__main__":
    unittest.main()
