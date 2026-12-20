import copy
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from reportlab.pdfgen import canvas

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from supplier_original_extract import scan, verified_documents, candidate_fields, extract_pages
from supplier_original_review import check_packet

ID = "00000000-0000-4000-8000-000000000001"
LINES = ["Supplier: Test Parts", "Invoice Number: TEST-100", "Invoice Date: 2026-11-02",
         "Currency: EUR", "Net Total: 100.00", "VAT Total: 23.00", "Gross Total: 123.00",
         "Part Description: Test brake part", "Part Number: TEST-PART", "Quantity: 2",
         "Unit Net: 50.00", "VAT Rate: 23", "Line Net: 100.00", "Line VAT: 23.00",
         "Line Gross: 123.00", "Registration: TEST-REG", "Vehicle Make: Test Make",
         "Vehicle Model: Test Model", "RRP: 70.00", "RRP VAT Basis: inclusive"]


class OfflineOriginalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.originals = self.root / "originals"
        self.originals.mkdir()
        self.path = self.originals / "test.pdf"
        pdf = canvas.Canvas(str(self.path))
        for i, line in enumerate(LINES):
            pdf.drawString(35, 800-i*24, line)
        pdf.save()
        data = self.path.read_bytes()
        doc = {"xero_invoice_id": ID, "supplier": "Test Parts", "invoice_number": "TEST-100",
               "invoice_date": "2026-11-02", "currency": "EUR", "register_gross": "123.00",
               "source_file_name": self.path.name, "source_file_bytes": len(data),
               "source_sha256": hashlib.sha256(data).hexdigest(), "source_format": "pdf",
               "link_basis": "operator_selected_unverified", "original_reviewed": False}
        self.manifest = {"schema_version": 1, "supplier": "Test Parts", "month": "2026-11",
                         "batch_number": 1, "source_coverage": "unverified", "documents": [doc],
                         "financial_rows_written": 0, "original_reviewed": False, "unassigned_files": 0}

    def packet(self):
        manifest_path = self.root / "manifest.json"
        manifest_path.write_text(json.dumps(self.manifest))
        scan(manifest_path, self.originals, self.root / "out")
        return json.loads((self.root / "out" / (ID + ".review.json")).read_text())

    def reviewed(self):
        packet = self.packet()
        review = packet["review"]
        review["original_visually_checked"] = True
        review["invoice"] = {"supplier": "Test Parts", "invoice_number": "TEST-100",
                             "invoice_date": "2026-11-02", "currency": "EUR",
                             "invoice_total_ex_vat": "100.00", "invoice_total_vat": "23.00",
                             "invoice_total_inc_vat": "123.00"}
        review["lines"] = [{"line_ref": "1", "line_type": "part", "description": "Test brake part",
                            "part_number": "TEST-PART", "quantity": "2", "unit_ex_vat": "50",
                            "vat_rate": "23", "line_ex_vat": "100", "line_vat": "23",
                            "line_inc_vat": "123", "registration": "TEST-REG", "make": "Test Make",
                            "model": "Test Model", "recommended_retail": "70.00",
                            "retail_vat_included": True}]
        hints = packet["field_candidates"]
        for k in review["invoice"]:
            review["field_evidence"]["invoice." + k] = hints[k][0]["evidence"]
        for k in review["lines"][0]:
            if k == "line_ref":
                continue
            hint = {"line_type": "description", "retail_vat_included": "retail_vat_basis"}.get(k, k)
            review["field_evidence"]["lines.0." + k] = hints[hint][0]["evidence"]
        return packet

    def test_pdf_text_and_review_only(self):
        packet = self.packet()
        self.assertEqual(packet["status"], "needs_original_review")
        self.assertEqual(packet["field_candidates"]["quantity"][0]["value"], "2")
        self.assertEqual(packet["field_candidates"]["recommended_retail"][0]["value"], "70.00")
        self.assertEqual(packet["transcript"][0]["method"], "pdf_text")
        self.assertFalse(packet["review"]["original_visually_checked"])
        self.assertEqual(packet["review"]["lines"], [])
        self.assertEqual(packet["financial_rows_written"], 0)

    def test_reconciled_but_never_posted(self):
        result = check_packet(self.reviewed())
        self.assertEqual(result["status"], "locally_reconciled_needs_server_review")
        self.assertEqual(result["parts"], 1)
        self.assertEqual(result["financial_rows_written"], 0)
        self.assertFalse(result["original_reviewed_on_server"])

    def test_review_holds_bad_values(self):
        packet = self.reviewed()
        changes = [("quantity", "3"), ("vat_rate", "13.5"), ("make", None),
                   ("retail_vat_included", None), ("line_type", "other"),
                   ("line_ex_vat", "99"), ("line_discount_ex_vat", "2")]
        for field, value in changes:
            with self.subTest(field=field):
                changed = copy.deepcopy(packet)
                changed["review"]["lines"][0][field] = value
                with self.assertRaises(ValueError):
                    check_packet(changed)
        for field, value in [("invoice_number", "WRONG"), ("invoice_total_inc_vat", "124")]:
            changed = copy.deepcopy(packet)
            changed["review"]["invoice"][field] = value
            with self.assertRaises(ValueError):
                check_packet(changed)

    def test_evidence_and_visual_review_required(self):
        packet = self.reviewed()
        packet["review"]["original_visually_checked"] = False
        with self.assertRaises(ValueError):
            check_packet(packet)
        packet["review"]["original_visually_checked"] = True
        packet["review"]["field_evidence"]["lines.0.make"]["text"] = "Modified"
        with self.assertRaises(ValueError):
            check_packet(packet)

    def test_hash_rejects_tampering(self):
        self.path.write_bytes(self.path.read_bytes()[:-1] + b"X")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            verified_documents(self.manifest, self.originals)

    def test_duplicate_path_traversal_and_bad_dates(self):
        for key, value in [("source_file_name", "../test.pdf"), ("invoice_date", "2026-11-31"),
                           ("source_format", "exe"), ("original_reviewed", True)]:
            changed = copy.deepcopy(self.manifest)
            changed["documents"][0][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                verified_documents(changed, self.originals)
        changed = copy.deepcopy(self.manifest)
        changed["documents"].append(copy.deepcopy(changed["documents"][0]))
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            verified_documents(changed, self.originals)

    def test_symlink_rejected(self):
        link = self.originals / "link.pdf"
        link.symlink_to(self.path)
        self.manifest["documents"][0]["source_file_name"] = link.name
        with self.assertRaisesRegex(ValueError, "unsafe"):
            verified_documents(self.manifest, self.originals)

    def test_ambiguous_values_kept(self):
        pages = [{"page": 1, "method": "ocr", "lines": [
            {"line": 1, "text": "Quantity: 1"}, {"line": 2, "text": "Quantity: 2"},
            {"line": 3, "text": "Transit wheel bearing  95.00"}]}]
        fields, rows = candidate_fields(pages)
        self.assertEqual(len(fields["quantity"]), 2)
        self.assertNotIn("make", fields)
        self.assertEqual(rows[0]["line_type_hint"], "other")

    def test_extraction_error_holds(self):
        with patch("supplier_original_extract.extract_pages", side_effect=ValueError("broken")):
            packet = self.packet()
        self.assertEqual(packet["status"], "held_extraction_error")
        self.assertEqual(packet["financial_rows_written"], 0)

    def test_existing_output_refused(self):
        self.packet()
        with self.assertRaisesRegex(ValueError, "already exists"):
            scan(self.root / "manifest.json", self.originals, self.root / "out")

    def test_mobile_exif_orientation_preserves_original(self):
        from PIL import Image, ImageDraw, ImageFont
        image = Image.new("RGB", (1700, 900), "white")
        drawer = ImageDraw.Draw(image)
        font = ImageFont.truetype("DejaVuSans.ttf", 50)
        drawer.text((50, 50), "Invoice Number: ORIENT-100", fill="black", font=font)
        drawer.text((50, 160), "Quantity: 2", fill="black", font=font)
        # A camera stores sideways pixels; orientation 6 displays clockwise.
        sideways = image.transpose(Image.Transpose.ROTATE_90)
        exif = sideways.getexif()
        exif[274] = 6
        path = self.root / "mobile.jpg"
        sideways.save(path, exif=exif, quality=95)
        before = path.read_bytes()
        pages = extract_pages(before, "jpeg")
        fields, _ = candidate_fields(pages)
        self.assertEqual(fields["invoice_number"][0]["value"], "ORIENT-100")
        self.assertEqual(fields["quantity"][0]["value"], "2")
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(pages[0]["method"], "ocr")

    def test_scanned_pdf_ocr(self):
        from PIL import Image, ImageDraw, ImageFont
        image = Image.new("RGB", (1700, 900), "white")
        drawer = ImageDraw.Draw(image)
        font = ImageFont.truetype("DejaVuSans.ttf", 42)
        drawer.text((50, 50), "Invoice Number: OCR-TEST-100", fill="black", font=font)
        drawer.text((50, 130), "Quantity: 2", fill="black", font=font)
        img = self.root / "scan.png"
        image.save(img)
        pdf = self.root / "scan.pdf"
        c = canvas.Canvas(str(pdf), pagesize=(850, 450))
        c.drawImage(str(img), 0, 0, 850, 450)
        c.save()
        pages = extract_pages(pdf.read_bytes(), "pdf")
        self.assertEqual(pages[0]["method"], "ocr")
        fields, _ = candidate_fields(pages)
        self.assertEqual(fields["quantity"][0]["value"], "2")
        pages = extract_pages(img.read_bytes(), "png")
        self.assertEqual(pages[0]["method"], "ocr")
        self.assertEqual(candidate_fields(pages)[0]["quantity"][0]["value"], "2")


if __name__ == "__main__":
    unittest.main()
