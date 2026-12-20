import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
from supplier_handoff_fixture import create_fixture, ID
from supplier_prepare_staging import prepare_batch, verify_review_values


class HandoffTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        self.root=Path(temp.name);self.f=create_fixture(self.root)
        self.packet=json.loads(self.f["packet"].read_text())

    def prepare(self):
        return prepare_batch(self.f["manifest"],self.f["originals"],self.f["reviews"],self.f["snapshot"],self.root/"out")

    def hold(self):
        result=self.prepare()
        self.assertEqual(result["prepared"],0,result)
        self.assertEqual(result["held"],1,result)
        self.assertEqual(result["financial_rows_written"],0)
        self.assertFalse((self.root/"out"/"import-validation-batch.json").exists())
        return result

    def save_packet(self):
        self.f["packet"].write_text(json.dumps(self.packet))

    def test_actual_pdf_to_review_batch(self):
        original=self.f["original"].read_bytes()
        packet=self.f["packet"].read_bytes()
        out=self.prepare()
        self.assertEqual(out["prepared"],1,out)
        self.assertEqual(out["staging_rows_written"],0)
        self.assertEqual(out["financial_rows_written"],0)
        batch=json.loads((self.root/"out"/"import-validation-batch.json").read_text())
        r=batch["invoices"][0];e=batch["review_handoff"]["invoice_evidence"][0]
        self.assertEqual(r["source_document_id"],"xero-register:"+ID)
        self.assertEqual(r["source_system"],"manual_original")
        self.assertEqual(r["invoice_total_inc_vat"],"145.70")
        self.assertEqual(r["lines"][0]["recommended_retail"],"70.00")
        self.assertEqual(r["lines"][1]["line_type"],"delivery")
        self.assertEqual(e["part_lines"],[{"line_ref":"part-1","status":"candidate_agrees_with_printed_vehicle"}])
        self.assertFalse(batch["review_handoff"]["original_verified_on_server"])
        self.assertNotIn("transcript",json.dumps(batch))
        self.assertEqual(self.f["original"].read_bytes(),original)
        self.assertEqual(self.f["packet"].read_bytes(),packet)

    def test_archive_conflict_hold(self):
        snap=json.loads(self.f["snapshot"].read_text());snap["vehicles"][0]["model"]="Transit Connect"
        self.f["snapshot"].write_text(json.dumps(snap))
        self.assertIn("held_vehicle_conflict",self.hold()["documents"][0]["reason"])

    def test_archive_missing_hold(self):
        snap=json.loads(self.f["snapshot"].read_text());snap["vehicles"]=[];snap["row_count"]=0
        self.f["snapshot"].write_text(json.dumps(snap))
        self.assertIn("held_no_archive_match",self.hold()["documents"][0]["reason"])

    def test_edited_transcript_hold(self):
        self.packet["transcript"][0]["lines"][0]["text"]="Tax Invoice revised"
        self.save_packet()
        self.assertIn("transcript changed",self.hold()["documents"][0]["reason"])

    def test_register_candidate_tampering_hold(self):
        self.packet["register_candidate"]["invoice_number"]="WRONG"
        self.save_packet()
        self.assertIn("metadata changed",self.hold()["documents"][0]["reason"])

    def test_original_bytes_tampering_rejects_batch(self):
        raw=self.f["original"].read_bytes();self.f["original"].write_bytes(raw[:-1]+b"X")
        with self.assertRaisesRegex(ValueError,"SHA-256"):
            self.prepare()

    def test_semantically_wrong_amount_even_when_arithmetic_matches(self):
        line=self.packet["review"]["lines"][0]
        line["quantity"]="1";line["unit_ex_vat"]="100.00"
        self.save_packet()
        self.assertIn("Printed line value",self.hold()["documents"][0]["reason"])

    def test_unverified_document_kind(self):
        self.packet["review"]["invoice"]["document_kind"]="credit_note"
        self.save_packet()
        self.assertIn("positive invoice",self.hold()["documents"][0]["reason"])

    def test_sales_credit_elsewhere_in_transcript_blocks_positive_review(self):
        self.packet["transcript"][0]["lines"].append({"line": 999, "text": "Sales Credit"})
        with self.assertRaisesRegex(ValueError, "Possible credit"):
            verify_review_values(self.packet)

    def test_rrp_vat_basis_inconsistent(self):
        self.packet["review"]["lines"][0]["retail_vat_included"]=False
        self.save_packet()
        self.assertIn("RRP VAT basis",self.hold()["documents"][0]["reason"])

    def test_empty_vehicle_label_not_filled(self):
        self.packet["review"]["lines"][0]["model"]=None
        self.save_packet()
        self.hold()

    def test_missing_review_file_hold(self):
        self.f["packet"].unlink()
        self.hold()

    def test_output_must_be_new(self):
        self.prepare()
        with self.assertRaisesRegex(ValueError,"already exists"):
            self.prepare()


if __name__=="__main__":
    unittest.main()
