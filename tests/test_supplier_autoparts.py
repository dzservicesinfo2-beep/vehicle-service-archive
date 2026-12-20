import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from supplier_autoparts import table_hint, reference_warning
from supplier_original_extract import credit_evidence

HEADER = "Qty Part No Description Locn RRP VAT% Nett Ext"
ROW = "2 XYZ123 Filter 10.00 23.00 5.00 10.00"


def parse(*texts):
    return table_hint([{"line": i, "text": t} for i, t in enumerate(texts, 1)], "12.30", "test")


class TableReview(unittest.TestCase):
    def test_inventory_count_outside_extended_amount(self):
        self.assertTrue(parse(HEADER, ROW + " (3)")["gross_matches_register"])
        self.assertFalse(parse(HEADER, ROW + " (3.99)")["rows"])

    def test_credit_header_overrides_invoice_number_label(self):
        for value in ["Sales Credit", "Credit Note", "Credit Memo", "Total €-12.30", "Total -€12.30"]:
            self.assertTrue(credit_evidence([{"lines": [{"text": value}, {"text": "Invoice No: TEST"}]}]))
        self.assertFalse(credit_evidence([{"lines": [{"text": "Sales Invoice"}, {"text": "Total €12.30"}]}]))

    def test_scoped_to_table(self):
        self.assertFalse(parse(ROW)["rows"])
        self.assertFalse(parse(HEADER, "*** footer", ROW)["rows"])

    def test_conservative_hints(self):
        result = parse(HEADER.replace("Locn", ". Locn"), ROW, "1 Z01 Coming Back 23.00 0.00 0.00")
        self.assertEqual(len(result["zero_markers"]), 1)
        self.assertEqual(len(result["rows"]), 1)
        self.assertIsNone(result["rows"][0]["rrp_vat_included"])
        self.assertTrue(result["gross_matches_register"])
        self.assertTrue(result["review_required"])
        self.assertFalse(result["coverage_verified"])

    def test_bad_amounts_stay_unparsed(self):
        for row in [ROW[:-5] + "10.10", ROW.replace("5.00", "500"),
                    ROW.replace("Filter", "Credit"), ROW + " 9.91", ROW.replace("2 XYZ", "-2 XYZ")]:
            result = parse(HEADER, row)
            self.assertFalse(result["rows"])
            self.assertTrue(result["unparsed_amounts"])

    def test_never_deduplicate_repeated_purchases(self):
        result = parse(HEADER, ROW, ROW)
        self.assertEqual(len(result["rows"]), 2)
        self.assertFalse(result["gross_matches_register"])

    def test_tax_rounded_per_rate(self):
        line = "1 XYZ123 Filter 0.08 23.00 0.03 0.03"
        self.assertEqual(parse(HEADER, line, line)["calculated_vat"], "0.01")

    def test_reference_is_a_warning_only(self):
        pages = [{"lines": [{"line": 1, "text": "Invoice GI123456"}]}]
        self.assertEqual(reference_warning("G1123456", pages)["ocr_alternative"], "GI123456")
        self.assertIsNone(reference_warning("G1123457", pages))
        self.assertIsNone(reference_warning("GI123456", pages))
        pages[0]["lines"][0]["text"] += "0"
        self.assertIsNone(reference_warning("G1123456", pages))
