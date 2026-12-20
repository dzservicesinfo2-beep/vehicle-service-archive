"""Offline-only original invoice text extraction and conservative review preparation.

No network, database access, automatic approval or financial writes.
"""
import argparse
import hashlib
import json
import re
import subprocess
import tempfile
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path
from uuid import UUID

MAX_FILES = 50
MAX_FILE_BYTES = 40_000_000
MAX_BATCH_BYTES = 200_000_000
MAX_PAGES = 20
MAX_PAGE_TEXT = 100_000
MAX_PIXELS = 30_000_000
MAX_JSON = 5_000_000

# Label matches are hints, not parser assertions. Never assume a supplier's layout.
LABELS = {
    "supplier": r"supplier|supplier name",
    "invoice_number": r"invoice (?:no\.?|number|ref(?:erence)?)",
    "invoice_date": r"invoice date",
    "currency": r"currency",
    "invoice_total_ex_vat": r"subtotal(?: excl\.? vat)?|net total|total ex(?:cl)?\.? vat",
    "invoice_total_vat": r"vat total|total vat",
    "invoice_total_inc_vat": r"invoice total|gross total|total inc(?:l)?\.? vat|amount due",
    "registration": r"vehicle reg(?:istration)?\.?|registration(?: number)?|reg(?:istration)? no\.?",
    "make": r"vehicle make|make",
    "model": r"vehicle model|model",
    "vehicle_year": r"vehicle year|year",
    "part_number": r"part (?:no\.?|number|code)|sku",
    "description": r"part description|description",
    "quantity": r"qty\.?|quantity",
    "unit_ex_vat": r"unit (?:net|price excl\.? vat|cost excl\.? vat)",
    "vat_rate": r"vat rate",
    "line_ex_vat": r"line net|line total excl\.? vat",
    "line_vat": r"line vat",
    "line_inc_vat": r"line gross|line total incl\.? vat",
    "recommended_retail": r"rrp|recommended retail(?: price)?",
    "retail_vat_basis": r"rrp (?:vat basis|vat included)|retail vat basis",
}
PATTERNS = {key: re.compile(r"^\s*(?:" + label + r")\s*[:=]\s*(\S.*?)\s*$", re.I)
            for key, label in LABELS.items()}
LINE_HEADERS = ("line_ref", "line_type", "description", "part_number", "quantity",
                "unit_ex_vat", "vat_rate", "line_ex_vat", "line_vat", "line_inc_vat",
                "registration", "make", "model", "vehicle_year", "recommended_retail",
                "retail_vat_included")
INVOICE_HEADERS = ("supplier", "invoice_number", "invoice_date", "currency",
                   "invoice_total_ex_vat", "invoice_total_vat", "invoice_total_inc_vat")
LINE_TYPES = ("part", "delivery", "surcharge", "labour", "overhead", "discount", "other")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def strict_json(path):
    path = Path(path)
    require(path.is_file() and path.stat().st_size <= MAX_JSON, "Invalid or oversized JSON")
    def unique_pairs(pairs):
        result = {}
        for k, v in pairs:
            require(k not in result, "Duplicate JSON key")
            result[k] = v
        return result
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_pairs,
                      parse_float=Decimal, parse_constant=lambda _: (_ for _ in ()).throw(ValueError("Nonfinite number")))


def monetary(value):
    require(not isinstance(value, bool) and value is not None, "Missing register gross")
    s = str(value)
    require(re.fullmatch(r"[0-9]+(?:\.[0-9]{1,2})?", s) is not None,
            "Register gross must be nonnegative currency with 2 decimals at most")
    return Decimal(s)


def iso_day(s):
    try:
        return isinstance(s, str) and date.fromisoformat(s).isoformat() == s
    except ValueError:
        return False


def verified_documents(manifest, originals):
    require(isinstance(manifest, dict) and manifest.get("schema_version") == 1
            and manifest.get("source_coverage") == "unverified"
            and manifest.get("financial_rows_written") == 0
            and manifest.get("original_reviewed") is False, "Unsupported or already reviewed manifest")
    docs = manifest.get("documents")
    require(isinstance(docs, list) and 1 <= len(docs) <= MAX_FILES, "Invalid batch size")
    originals = Path(originals).resolve(strict=True)
    require(originals.is_dir(), "Original directory missing")
    ids, hashes, names = set(), set(), set()
    total = 0
    results = []
    for doc in docs:
        require(isinstance(doc, dict), "Invalid manifest document")
        identity = doc.get("xero_invoice_id")
        try:
            require(str(UUID(identity)) == identity.lower(), "Invalid register ID")
        except (ValueError, AttributeError, TypeError):
            raise ValueError("Invalid register ID") from None
        name, digest, size = (doc.get(k) for k in ("source_file_name", "source_sha256", "source_file_bytes"))
        fmt = doc.get("source_format")
        require(isinstance(name, str) and 1 <= len(name) <= 400 and name not in (".", "..")
                and not any(c in name for c in "/\\\0:") and Path(name).name == name,
                "Invalid original filename")
        require(isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest), "Invalid hash")
        require(type(size) is int and 1 <= size <= MAX_FILE_BYTES, "Invalid file size")
        require(fmt in ("pdf", "png", "jpeg"), "Unsupported source format")
        require(identity.lower() not in ids and digest not in hashes and name.casefold() not in names,
                "Duplicate register ID, fingerprint or filename")
        require(doc.get("link_basis") == "operator_selected_unverified"
                and doc.get("original_reviewed") is False, "Unverified operator link required")
        require(isinstance(doc.get("supplier"), str) and doc["supplier"].strip()
                and doc["supplier"] == manifest.get("supplier"), "Invalid supplier")
        require(isinstance(doc.get("invoice_number"), str) and doc["invoice_number"].strip(),
                "Missing invoice reference")
        day = doc.get("invoice_date")
        require(iso_day(day) and day[:7] == manifest.get("month"), "Invalid batch date")
        require(isinstance(doc.get("currency"), str) and re.fullmatch(r"[A-Z]{3}", doc["currency"]),
                "Invalid currency")
        monetary(doc.get("register_gross"))
        total += size
        require(total <= MAX_BATCH_BYTES, "Batch byte limit exceeded")
        path = originals / name
        require(not path.is_symlink() and path.is_file() and path.stat().st_size == size,
                "Source missing, unsafe or size mismatch")
        data = path.read_bytes()
        require(len(data) == size and hashlib.sha256(data).hexdigest() == digest,
                "Source SHA-256 mismatch")
        signatures = {"pdf": b"%PDF-", "png": b"\x89PNG\r\n\x1a\n", "jpeg": b"\xff\xd8\xff"}
        require(data.startswith(signatures[fmt]), "Source signature mismatch")
        ids.add(identity.lower()); hashes.add(digest); names.add(name.casefold())
        # Keep the verified bytes, not a mutable path, for the later extraction.
        results.append((doc, data))
    return results


def run_text(args, timeout=30):
    result = subprocess.run(args, capture_output=True, timeout=timeout, check=True)
    require(len(result.stdout) <= MAX_PAGE_TEXT * 4, "Extracted output exceeds safety limit")
    return result.stdout.decode("utf-8", errors="replace")


def ocr_image(path):
    from PIL import Image, ImageOps
    with Image.open(path) as im:
        require(im.width * im.height <= MAX_PIXELS, "Image pixel limit exceeded")
        require(getattr(im, "n_frames", 1) == 1, "Multiple image frames unsupported")
        im.verify()
    # Read orientation only after validation, on a fresh instance: PNG EXIF
    # access can load pixels and make Pillow's verify() unavailable.
    with Image.open(path) as im:
        orientation = im.getexif().get(274, 1)
    # Mobile photographs often store raw sideways pixels and an EXIF display
    # orientation. OCR must read the same orientation as the original viewer.
    # Preserve source bytes and fingerprint; the normalised raster is temporary.
    if orientation in (2, 3, 4, 5, 6, 7, 8):
        with tempfile.TemporaryDirectory(prefix="supplier-ocr-orient-") as directory:
            normalized = Path(directory) / "oriented.png"
            with Image.open(path) as im:
                ImageOps.exif_transpose(im).convert("RGB").save(normalized)
            return run_text(["tesseract", str(normalized), "stdout", "-l", "eng"], timeout=45)
    return run_text(["tesseract", str(path), "stdout", "-l", "eng"], timeout=45)


def extract_pages(data, fmt):
    with tempfile.TemporaryDirectory(prefix="supplier-original-") as directory:
        root = Path(directory)
        path = root / ("source." + fmt)
        path.write_bytes(data)
        pages = []
        if fmt == "pdf":
            info = run_text(["pdfinfo", str(path)])
            match = re.search(r"^Pages:\s+(\d+)\s*$", info, re.M)
            require(match and 1 <= int(match.group(1)) <= MAX_PAGES, "PDF page limit or invalid PDF")
            for number in range(1, int(match.group(1)) + 1):
                text = run_text(["pdftotext", "-f", str(number), "-l", str(number),
                                 "-layout", str(path), "-"])
                method = "pdf_text"
                # A nearly empty text layer is often a scanned invoice; OCR is review-only.
                if len(re.sub(r"\s", "", text)) < 30:
                    prefix = root / f"page-{number}"
                    subprocess.run(["pdftoppm", "-f", str(number), "-l", str(number),
                                    "-singlefile", "-scale-to", "3000", "-png",
                                    str(path), str(prefix)], capture_output=True, timeout=45, check=True)
                    text = ocr_image(prefix.with_suffix(".png"))
                    method = "ocr"
                pages.append((number, method, text))
        else:
            pages.append((1, "ocr", ocr_image(path)))
        result = []
        for number, method, text in pages:
            require(len(text) <= MAX_PAGE_TEXT, "Page text exceeds safety limit")
            result.append({"page": number, "method": method,
                           "lines": [{"line": i, "text": line} for i, line in
                                     enumerate(text.splitlines(), 1) if line.strip()]})
        return result


def line_type_hint(value):
    # A descriptive part name alone does not establish a purchasable part or fitment.
    groups = {"delivery": r"\b(?:delivery|freight|carriage|postage)\b",
              "surcharge": r"\b(?:surcharge|core charge)\b",
              "labour": r"\b(?:labou?r|workshop time)\b",
              "overhead": r"\b(?:rent|utility|subscription)\b",
              "discount": r"\b(?:discount|rebate|credit)\b"}
    matches = [key for key, pattern in groups.items() if re.search(pattern, value, re.I)]
    return matches[0] if len(matches) == 1 else "other"


def candidate_fields(pages):
    hints = {key: [] for key in LABELS}
    possible_rows = []
    for page in pages:
        for line in page["lines"]:
            value = line["text"]
            evidence = {"page": page["page"], "line": line["line"], "text": value}
            for key, regex in PATTERNS.items():
                match = regex.fullmatch(value)
                if match:
                    hints[key].append({"value": match.group(1), "evidence": evidence})
            # Layout-only cue: multi-column row or a labelled description is never
            # parsed into prices automatically when the supplier format is unknown.
            if re.search(r"\S\s{2,}\S", value) or PATTERNS["description"].fullmatch(value):
                possible_rows.append({"evidence": evidence, "line_type_hint": line_type_hint(value)})
    return {key: values for key, values in hints.items() if values}, possible_rows


def credit_evidence(pages):
    """A positive document-list amount can belong to a supplier credit."""
    for page in pages:
        content = "\n".join(line["text"] for line in page["lines"])
        if re.search(r"\b(?:sales\s+credit|credit\s+(?:note|memo))\b", content, re.I):
            return True
        if re.search(r"\b(?:grand\s+)?total\s*:?\s*(?:€\s*[-−]|[-−]\s*€)\s*\d", content, re.I):
            return True
    return False


def review_packet(doc, pages):
    hints, rows = candidate_fields(pages)
    return {
        "schema_version": 1, "status": "needs_original_review",
        "register_candidate": {**doc, "register_gross": str(monetary(doc["register_gross"]))},
        "transcript": pages, "field_candidates": hints, "possible_line_rows": rows,
        "review": {"original_visually_checked": False,
                   "invoice": {key: None for key in (*INVOICE_HEADERS, "document_kind")},
                   "lines": [],
                   "line_template": {key: None for key in LINE_HEADERS},
                   "field_evidence": {}, "notes": ""},
        "warnings": ["Operator-selected association is not a verified identity.",
                     "Text/OCR may be incomplete or incorrect; compare original visually.",
                     "Part references, quantities, units, VAT, RRP basis and vehicle identity require explicit evidence.",
                     "Do not infer make/model from part descriptions or unverified registration data."],
        "financial_rows_written": 0, "source_coverage": "unverified",
    }


def scan(manifest_path, originals, output):
    manifest = strict_json(manifest_path)
    verified = verified_documents(manifest, originals)
    output = Path(output)
    # Refuse reuse or accidental overwrite; keep source and derived review separate.
    require(not output.exists() and not output.is_symlink(), "Output directory already exists")
    require(output.resolve() != Path(originals).resolve(), "Output must be separate")
    output.mkdir(mode=0o700, parents=True)
    summary = []
    for doc, data in verified:
        name = doc["xero_invoice_id"].lower() + ".review.json"
        try:
            pages = extract_pages(data, doc["source_format"])
            packet = review_packet(doc, pages)
            if (doc["supplier"] == "Advanced Autoparts" and doc["source_format"] == "jpeg"
                    and doc["currency"] == "EUR" and len(pages) == 1):
                try:
                    from supplier_autoparts import photo_hints, reference_warning
                    ambiguity = reference_warning(doc["invoice_number"], pages)
                    if ambiguity:
                        packet["reference_warning"] = ambiguity
                        packet["warnings"].append("Check the printed invoice prefix against the register.")
                    packet["table_hint_passes"] = photo_hints(
                        data, pages, monetary(doc["register_gross"]), MAX_PIXELS)
                    packet["warnings"].append(
                        "Table OCR passes overlap. Never add them together. Check the full page, "
                        "including continuation lines, quantities, zero markers and printed totals.")
                except (OSError, ValueError, subprocess.SubprocessError, ImportError):
                    packet["warnings"].append("Table pass unavailable. Inspect the complete original.")
            status = "needs_original_review" if any(p["lines"] for p in pages) else "held_no_readable_text"
            packet["status"] = status
            if credit_evidence(pages):
                status = packet["status"] = "held_possible_credit"
                packet["warnings"].append("Check supplier credit against the original purchase before allocation.")
        except (OSError, ValueError, subprocess.SubprocessError, ImportError) as exc:
            status = "held_extraction_error"
            packet = {"schema_version": 1, "status": status, "register_candidate": {
                **doc, "register_gross": str(monetary(doc["register_gross"]))},
                "error_type": type(exc).__name__, "financial_rows_written": 0,
                "source_coverage": "unverified"}
        with (output / name).open("x", encoding="utf-8") as handle:
            json.dump(packet, handle, ensure_ascii=False, indent=2)
        summary.append({"register_id": doc["xero_invoice_id"], "packet": name, "status": status})
    result = {"documents": summary, "financial_rows_written": 0,
              "originals_verified_by_reviewer": 0, "source_coverage": "unverified"}
    with (output / "summary.json").open("x", encoding="utf-8") as handle:
        json.dump(result, handle, indent=2)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("originals", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        result = scan(args.manifest, args.originals, args.output)
        print(json.dumps({"documents_prepared": len(result["documents"]),
                          "held": sum(d["status"].startswith("held") for d in result["documents"]),
                          "financial_rows_written": 0}))
    except (OSError, ValueError) as exc:
        parser.exit(2, f"Extraction stopped: {exc}\n")


if __name__ == "__main__":
    main()
