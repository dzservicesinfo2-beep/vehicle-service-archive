"""Synthetic-only regression fixtures for the original-invoice extractor."""

import hashlib
import json
import os
import shutil
import stat
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import supplier_invoice_extract as ex


def sample_text():
    columns = [("Type", 13), ("Description", 30), ("Qty", 7), ("Unit Ex VAT", 17),
               ("VAT Rate", 13), ("Line Ex VAT", 17), ("Line VAT", 13), ("Line Inc VAT", 18),
               ("Registration", 17), ("Make", 12), ("Model", 14)]

    def row(values):
        return "  ".join(f"{v:<{w}}" for v, (_, w) in zip(values, columns))

    return "\n".join([
        "TAX INVOICE", "Supplier: Example supplier", "Invoice Number: TEST-001",
        "Invoice Date: 2026-07-20", "Currency: EUR", row([x[0] for x in columns]),
        row(["part", "Example replacement part", "2", "50.00", "23", "100.00", "23.00", "123.00", "241-D-12345", "Ford", "Transit"]),
        row(["surcharge", "Separate charge", "1", "20.00", "23", "20.00", "4.60", "24.60", "N/A", "N/A", "N/A"]),
        "Net Total: 120.00", "VAT Total: 27.60", "Invoice Total: 147.60",
    ])


def digital_pdf(path):
    from reportlab.pdfgen import canvas
    c = canvas.Canvas(str(path), pagesize=(1500, 900))
    c.setFont("Courier", 10)
    for i, line in enumerate(sample_text().splitlines()):
        c.drawString(35, 850-i*28, line)
    c.save()


def scan_image(path):
    from PIL import Image, ImageDraw, ImageFont
    img = Image.new("RGB", (1800, 1100), "white")
    draw = ImageDraw.Draw(img)
    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 55)
    for i, line in enumerate(["SUPPLIER INVOICE", "Supplier: Example supplier", "Invoice Number: SCAN-001",
                              "Invoice Date: 2026-07-20", "Currency: EUR", "Invoice Total: 123.00"]):
        draw.text((100, 100+i*135), line, font=font, fill="black")
    img.save(path)


class ModelTests(unittest.TestCase):
    def test_numeric_and_currency_basis(self):
        self.assertEqual(ex.numeric("EUR 1,234.56", currency="EUR"), "1234.56")
        self.assertIsNone(ex.numeric("GBP 100.00", currency="EUR"))
        self.assertIsNone(ex.numeric("23%"))
        self.assertEqual(ex.numeric("23%", 4, percent=True), "23")
        self.assertIsNone(ex.numeric("23%%", 4, percent=True))
        self.assertIsNone(ex.numeric("EUR 2", allow_currency=False))
        self.assertIsNone(ex.numeric("1e2"))
        self.assertIsNone(ex.numeric("1.234", 2))

    def test_dates_are_conservative(self):
        self.assertEqual(ex.invoice_date("2026-07-20"), "2026-07-20")
        self.assertEqual(ex.invoice_date("20/07/2026"), "2026-07-20")
        self.assertIsNone(ex.invoice_date("01/02/2026"))
        self.assertIsNone(ex.invoice_date("2026-02-31"))

    def test_archive_paths(self):
        self.assertTrue(ex.safe_member_name("folder/original.pdf"))
        for value in ("../original.pdf", "/original.pdf", "C:/original.pdf", "folder\\original.pdf", ""):
            self.assertFalse(ex.safe_member_name(value))

    def test_explicit_header_and_table(self):
        candidate, issues, headers = ex.structured_candidate([ex.Page(1, "text_layer", sample_text())], "test.pdf", "a"*64, "hubdoc")
        self.assertEqual(issues, [])
        self.assertEqual(candidate["supplier"], "Example supplier")
        self.assertEqual(candidate["source_document_id"], "sha256:" + "a"*64)
        self.assertEqual(candidate["lines"][0]["registration"], "241-D-12345")
        self.assertEqual(candidate["lines"][0]["model"], "Transit")
        self.assertEqual(candidate["lines"][1]["line_type"], "surcharge")
        self.assertTrue(headers["invoice_number"][0]["line"] > 0)

    def test_ambiguous_header_no_candidate(self):
        value = sample_text() + "\nInvoice Number: ANOTHER"
        candidate, issues, _ = ex.structured_candidate([ex.Page(1, "text_layer", value)], "test.pdf", "b"*64, "hubdoc")
        self.assertIsNone(candidate)
        self.assertIn("Missing or ambiguous printed field: invoice_number", issues)

    def test_currency_conflict_no_candidate(self):
        value = sample_text().replace("Invoice Total: 147.60", "Invoice Total: GBP 147.60")
        candidate, issues, _ = ex.structured_candidate([ex.Page(1, "text_layer", value)], "test.pdf", "b"*64, "hubdoc")
        self.assertIsNone(candidate)
        self.assertTrue(any("currency" in i for i in issues))

    def test_unfamiliar_table_not_guessed(self):
        candidate, issues, _ = ex.structured_candidate([ex.Page(1, "text_layer", "Invoice Number: NOT-SUPPORTED\nInvoice Date: 2026-07-20\nCurrency: EUR\nPart 40.00")], "test.pdf", "a"*64, "hubdoc")
        self.assertIsNone(candidate)
        self.assertTrue(issues)

    def test_missing_page_no_candidate(self):
        candidate, issues, _ = ex.structured_candidate([ex.Page(1, "text_layer", sample_text()), ex.Page(2, "unreadable", "")], "test.pdf", "a"*64, "hubdoc")
        self.assertIsNone(candidate)
        self.assertTrue(any("incomplete text evidence" in i for i in issues))

    def test_unprinted_vehicle_not_inferred(self):
        text = sample_text().replace("Registration", "Unknown column")
        candidate, _, _ = ex.structured_candidate([ex.Page(1, "text_layer", text)], "test.pdf", "b"*64, "hubdoc")
        self.assertIsNone(candidate)

    def test_split_candidate_batches(self):
        candidate, _, _ = ex.structured_candidate([ex.Page(1, "text_layer", sample_text())], "test.pdf", "a"*64, "hubdoc")
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            batches = ex.write_candidate_batches(root, [{"candidate": candidate}]*1001)
            self.assertEqual([x["invoices"] for x in batches], [1000, 1])
            self.assertEqual(len(json.loads((root/batches[1]["file"]).read_text())["invoices"]), 1)
            self.assertEqual(ex.write_candidate_batches(root, []), [])


@unittest.skipUnless(shutil.which("pdftotext") and shutil.which("pdfinfo"), "Poppler not installed")
class BatchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.pdf = self.root / "digital.pdf"
        digital_pdf(self.pdf)

    def tearDown(self):
        self.temp.cleanup()

    def test_actual_pdf_text_and_candidate(self):
        out = self.root / "output"
        result = ex.extract_batch(self.pdf, out, use_ocr=False)
        self.assertTrue(result["completed"])
        self.assertEqual(result["summary"]["structured_candidates"], 1)
        r = result["records"][0]
        self.assertEqual(r["pages"][0]["method"], "text_layer")
        self.assertEqual(r["sha256"], hashlib.sha256(self.pdf.read_bytes()).hexdigest())
        self.assertEqual(ex.sha256_file(out / r["evidence_file"]), r["evidence_sha256"])
        if os.name == "posix":
            self.assertEqual((out / r["evidence_file"]).stat().st_mode & 0o077, 0)
            self.assertEqual((out / "manifest.json").stat().st_mode & 0o077, 0)
        batch = json.loads((out / result["candidate_batches"][0]["file"]).read_text())
        self.assertEqual(batch["invoices"][0]["lines"][0]["description"], "Example replacement part")
        self.assertEqual(batch["invoices"][0]["lines"][0]["model"], "Transit")
        self.assertEqual(batch["invoices"][0]["invoice_total_inc_vat"], "147.60")

    def test_zip_duplicate_and_bad_originals(self):
        source = self.root / "hubdoc.zip"
        with zipfile.ZipFile(source, "w", zipfile.ZIP_DEFLATED) as z:
            z.write(self.pdf, "folder/first.pdf")
            z.write(self.pdf, "folder/copy.pdf")
            z.writestr("bad.pdf", "Not a PDF")
            z.writestr("info.txt", "Not an invoice")
            z.writestr("../unsafe.pdf", self.pdf.read_bytes())
            link = zipfile.ZipInfo("symlink.pdf"); link.create_system = 3; link.external_attr = (stat.S_IFLNK | 0o777) << 16
            z.writestr(link, "folder/first.pdf")
        result = ex.extract_batch(source, self.root/"zip-output", use_ocr=False)
        self.assertEqual(result["summary"]["statuses"], {"text_extracted": 1, "duplicate_file": 1, "failed": 1, "unsupported": 1, "skipped": 2})
        self.assertEqual(result["summary"]["structured_candidates"], 1)
        self.assertEqual(result["records"][1]["duplicate_of"], "folder/first.pdf")
        self.assertFalse((self.root/"unsafe.pdf").exists())

    def test_resume_reuses_and_rechecks_evidence(self):
        out = self.root/"resume-output"
        first = ex.extract_batch(self.pdf, out, use_ocr=False)
        second = ex.extract_batch(self.pdf, out, use_ocr=False, resume=True)
        self.assertTrue(second["records"][0]["resumed"])
        (out/first["records"][0]["evidence_file"]).write_text("Modified evidence")
        third = ex.extract_batch(self.pdf, out, use_ocr=False, resume=True)
        self.assertFalse(third["records"][0].get("resumed", False))
        self.assertEqual(third["records"][0]["evidence_sha256"], first["records"][0]["evidence_sha256"])

    def test_resume_after_interrupted_checkpoint(self):
        out = self.root/"checkpoint-output"
        first = ex.extract_batch(self.pdf, out, use_ocr=False)
        manifest = out/"manifest.json"
        ex.json_write(manifest, {"settings": first["settings"], "records": [], "completed": False})
        resumed = ex.extract_batch(self.pdf, out, use_ocr=False, resume=True)
        self.assertTrue(resumed["records"][0]["resumed"])
        self.assertTrue(resumed["completed"])

    def test_refuses_to_overwrite_unrelated_output(self):
        out = self.root/"occupied";out.mkdir();(out/"keep.txt").write_text("keep")
        with self.assertRaises(ex.ExtractionError):
            ex.extract_batch(self.pdf, out, use_ocr=False)
        self.assertEqual((out/"keep.txt").read_text(), "keep")

    @unittest.skipUnless(shutil.which("tesseract") and shutil.which("pdftoppm"), "Local OCR not installed")
    def test_scan_pdf_ocr_fallback(self):
        from reportlab.pdfgen import canvas
        image = self.root/"scan.png";scan_image(image)
        scanned = self.root/"scan.pdf"
        c = canvas.Canvas(str(scanned), pagesize=(900, 550));c.drawImage(str(image), 0, 0, width=900, height=550);c.save()
        no_ocr = ex.extract_batch(scanned, self.root/"without-ocr", use_ocr=False)
        self.assertEqual(no_ocr["records"][0]["status"], "partial_text")
        result = ex.extract_batch(scanned, self.root/"with-ocr", use_ocr=True)
        r = result["records"][0]
        self.assertEqual(r["pages"][0]["method"], "ocr")
        self.assertIn("SCAN-001", (self.root/"with-ocr"/r["evidence_file"]).read_text())
        self.assertFalse(r["candidate"])  # No explicit line-item layout, no invented rows.

    @unittest.skipUnless(shutil.which("tesseract") and shutil.which("pdftoppm"), "Local OCR not installed")
    def test_original_image_ocr(self):
        image = self.root/"scan.png";scan_image(image)
        result = ex.extract_batch(image, self.root/"image-output", use_ocr=True)
        r = result["records"][0]
        self.assertEqual(r["pages"][0]["method"], "ocr")
        self.assertIn("SCAN-001", (self.root/"image-output"/r["evidence_file"]).read_text())

    @unittest.skipUnless(shutil.which("tesseract") and shutil.which("pdftoppm"), "Local OCR not installed")
    def test_mixed_pdf_only_sparse_page_ocr(self):
        from reportlab.pdfgen import canvas
        image = self.root/"scan.png";scan_image(image)
        mixed = self.root/"mixed.pdf"
        c = canvas.Canvas(str(mixed), pagesize=(900, 550));c.setFont("Helvetica", 14)
        c.drawString(40, 480, "Synthetic invoice first page with sufficient searchable text and no line table")
        c.showPage();c.drawImage(str(image), 0, 0, width=900, height=550);c.save()
        result = ex.extract_batch(mixed, self.root/"mixed-output", use_ocr=True)
        self.assertEqual([p["method"] for p in result["records"][0]["pages"]], ["text_layer", "ocr"])
        self.assertEqual(result["candidate_batches"], [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
