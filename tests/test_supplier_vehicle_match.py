import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from supplier_vehicle_match import registration_key, lookup, read_snapshot, packet_report


def vehicle(reg="152-D-12345", make="Ford", model="Transit", year=2015):
    return {"registration": reg, "make": make, "model": model, "year": year}


def snapshot(rows):
    return {"schema_version": 1, "source": "public.vehicles", "row_count": len(rows),
            "generated_at": "2026-12-19T10:00:00Z", "vehicles": rows}


def packet(reg="152 d 12345", make="FORD", model="Transit", year=2015):
    values = {"registration": reg, "make": make, "model": model, "vehicle_year": year}
    text = ["Registration: " + reg, "Vehicle Make: " + str(make),
            "Vehicle Model: " + str(model), "Vehicle Year: " + str(year)]
    refs = {key: {"page": 1, "line": i+1, "text": text[i]} for i, key in enumerate(values)}
    return {"schema_version": 1, "status": "needs_original_review", "financial_rows_written": 0,
            "transcript": [{"page": 1, "method": "pdf_text", "lines": [
                {"line": i+1, "text": t} for i, t in enumerate(text)]}],
            "field_candidates": {"registration": [{"value": reg, "evidence": refs["registration"]}]},
            "review": {"original_visually_checked": True,
                       "lines": [{"line_type": "part", "line_ref": "1", **values}],
                       "field_evidence": {"lines.0."+k: v for k,v in refs.items()}}}


class VehicleMatcherTests(unittest.TestCase):
    def setUp(self):
        self.snap = snapshot([vehicle()])
        self.index, self.counts = read_snapshot(self.snap)

    def test_exact_case_space_hyphen_only(self):
        self.assertEqual(registration_key(" 152-d 12345 "), "152D12345")
        self.assertEqual(lookup(self.index, "152 d 12345")["status"], "unreviewed_registration_candidate")
        for value in ("152D1234S", "152O12345", "152D1234", "152D123456"):
            self.assertEqual(lookup(self.index, value)["status"], "held_no_archive_match")

    def test_invalid_placeholders_unicode_and_punctuation(self):
        for value in (None, "", "UNKNOWN", "123456", "152/D/12345", "152_D12345",
                      "152–D12345", "152\tD12345", "15２D12345", "15 D\n12345", "A"*40+"1"):
            with self.subTest(value=value):
                self.assertIsNone(registration_key(value))

    def test_duplicate_even_if_identical_held(self):
        idx, counts = read_snapshot(snapshot([vehicle(), vehicle("152D12345")]))
        result = lookup(idx, "152 D 12345")
        self.assertEqual(result["status"], "held_ambiguous_archive_key")
        self.assertEqual(result["candidate_count"], 2)
        self.assertIsNone(result["archive_candidate"])
        self.assertEqual(counts["duplicate_keys"], 1)

    def test_missing_and_invalid_archive_fields(self):
        for row, expected in [(vehicle(model=None), "held_incomplete_archive_vehicle"),
                              (vehicle(year="2015"), "held_invalid_archive_year")]:
            idx, _ = read_snapshot(snapshot([row]))
            self.assertEqual(lookup(idx, row["registration"])["status"], expected)

    def test_conflicting_model_and_year_held(self):
        for printed in [{"make":"Ford", "model":"Transit Connect"},
                        {"make":"Nissan", "model":"Transit"},
                        {"make":"Ford","model":"Transit","year":2016}]:
            self.assertEqual(lookup(self.index, "152D12345", printed)["status"], "held_vehicle_conflict")
        idx, _ = read_snapshot(snapshot([vehicle(year=None)]))
        self.assertEqual(lookup(idx, "152D12345", {"make":"Ford","model":"Transit","year":2015})["status"],
                         "held_archive_year_missing")

    def test_agreement_or_missing_only_candidate(self):
        self.assertEqual(lookup(self.index, "152D12345", {"make":"ford","model":" TRANSIT "})["status"],
                         "candidate_agrees_with_printed_vehicle")
        self.assertEqual(lookup(self.index, "152D12345", {})["status"],
                         "candidate_missing_printed_vehicle_labels")

    def test_snapshot_rejects_bad_count_source_and_private_fields(self):
        for key, value in [("row_count", 20), ("source", "other"), ("generated_at", "today")]:
            changed = copy.deepcopy(self.snap)
            changed[key] = value
            with self.assertRaises(ValueError):
                read_snapshot(changed)
        changed = copy.deepcopy(self.snap)
        changed["vehicles"][0]["customer_name"] = "Example"
        with self.assertRaises(ValueError):
            read_snapshot(changed)

    def test_packet_candidate_without_mutating_sources(self):
        original = packet()
        before = copy.deepcopy(original)
        report = packet_report(original, self.snap)
        self.assertEqual(original, before)
        self.assertEqual([r["status"] for r in report["results"]],
                         ["unreviewed_registration_candidate", "candidate_agrees_with_printed_vehicle"])
        self.assertEqual(report["financial_rows_written"], 0)
        self.assertEqual(report["vehicle_rows_written"], 0)
        self.assertFalse(report["original_packet_modified"])
        self.assertTrue(all(not r["fitment_verified"] for r in report["results"]))

    def test_unreviewed_or_fake_evidence_holds(self):
        original = packet()
        original["review"]["original_visually_checked"] = False
        self.assertEqual(packet_report(original, self.snap)["results"][1]["status"], "held_visual_review_required")
        original = packet()
        original["review"]["field_evidence"]["lines.0.registration"]["text"] = "fabricated"
        self.assertEqual(packet_report(original, self.snap)["results"][1]["status"], "held_registration_evidence_missing")
        original = packet()
        original["review"]["lines"][0]["registration"] = "152D1234"
        self.assertEqual(packet_report(original, self.snap)["results"][1]["status"], "held_registration_evidence_missing")
        original = packet()
        original["review"]["lines"][0]["make"] = "Nissan"
        self.assertEqual(packet_report(original, self.snap)["results"][1]["status"], "held_printed_vehicle_evidence_missing")

    def test_conflicting_source_label_and_multi_hint(self):
        original = packet(model="Transit Connect")
        self.assertEqual(packet_report(original, self.snap)["results"][1]["status"], "held_vehicle_conflict")
        original = packet()
        original["field_candidates"]["registration"].append({"value":"152D123456", "evidence": {
            "page":1,"line":1,"text":"Registration: 152 d 12345"}})
        results = packet_report(original, self.snap)["results"]
        self.assertEqual(results[1]["status"], "held_registration_evidence_missing")
        self.assertEqual(len(results), 3)

    def test_no_registration_is_not_inferred(self):
        original = packet()
        original["field_candidates"] = {}
        original["review"]["lines"] = []
        report = packet_report(original, self.snap)
        self.assertTrue(report["no_registration_candidates"])
        self.assertEqual(report["results"], [])

    def test_cli_writes_new_sidecar_and_refuses_overwrite(self):
        script = Path(__file__).resolve().parents[1] / "scripts" / "supplier_vehicle_match.py"
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            source, snap, out = root/"packet.json", root/"snapshot.json", root/"report.json"
            source.write_text(json.dumps(packet()))
            snap.write_text(json.dumps(self.snap))
            old = source.read_bytes()
            cmd = [sys.executable, str(script), str(source), str(snap), str(out)]
            self.assertEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
            report = json.loads(out.read_text())
            self.assertEqual(len(report["review_packet_sha256"]), 64)
            self.assertEqual(source.read_bytes(), old)
            before = out.read_bytes()
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
            self.assertEqual(out.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
