#!/usr/bin/env python3
"""Local, read-only original-document extraction for the DZ Services Data Centre.

Produces page evidence and conservative structured candidates. No database/API
access, no external OCR, no inference of unprinted financial or vehicle fields.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile
from dataclasses import dataclass
from datetime import date
from pathlib import Path, PurePosixPath


VERSION = 1
SUPPORTED = {".pdf", ".jpg", ".jpeg", ".png", ".tif", ".tiff"}
MAX_FILES = 2000
MAX_FILE_BYTES = 48 * 1024 * 1024
MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
MAX_TEXT_BYTES = 4 * 1024 * 1024
MAX_PAGES = 25
MAX_IMAGE_PIXELS = 40_000_000
MAX_SIDE = 2600


class ExtractionError(Exception):
    pass


@dataclass
class Page:
    number: int
    method: str
    text: str
    warning: str = ""


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def private_text_write(path: Path, value: str) -> None:
    # Temporary files use private permissions and are atomically replaced in the output directory.
    name = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         prefix=".dz-", suffix=".tmp", delete=False) as stream:
            name = Path(stream.name)
            stream.write(value)
        name.replace(path)
    finally:
        if name is not None:
            name.unlink(missing_ok=True)


def json_write(path: Path, data: object) -> None:
    private_text_write(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def safe_member_name(name: str) -> bool:
    if not name or "\x00" in name or "\\" in name:
        return False
    p = PurePosixPath(name)
    return not p.is_absolute() and not re.match(r"^[A-Za-z]:", name) and ".." not in p.parts


def copy_limited(stream, target: Path, maximum: int) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with target.open("wb") as out:
        while chunk := stream.read(1024 * 1024):
            size += len(chunk)
            if size > maximum:
                raise ExtractionError("Original exceeds the configured byte limit")
            digest.update(chunk)
            out.write(chunk)
    return digest.hexdigest(), size


def enough_text(value: str) -> bool:
    return sum(c.isalnum() for c in value) >= 30


def run_tool(args: list[str], timeout: int) -> bytes:
    env = {**os.environ, "LC_ALL": "C", "OMP_THREAD_LIMIT": "1"}
    try:
        result = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True,
                                timeout=timeout, check=False, env=env)
    except subprocess.TimeoutExpired as exc:
        raise ExtractionError(f"{args[0]} timed out") from exc
    except OSError as exc:
        raise ExtractionError(f"{args[0]} unavailable") from exc
    if result.returncode != 0:
        raise ExtractionError(f"{args[0]} could not read this original")
    if len(result.stdout) > MAX_TEXT_BYTES:
        raise ExtractionError(f"{args[0]} output exceeds the text limit")
    return result.stdout


def ocr_image(path: Path, language: str) -> str:
    raw = run_tool(["tesseract", str(path), "stdout", "-l", language, "--psm", "6",
                    "-c", "preserve_interword_spaces=1"], 60)
    return raw.decode("utf-8", errors="replace").strip()


def pdf_pages(path: Path, temp: Path, use_ocr: bool, language: str) -> list[Page]:
    with path.open("rb") as stream:
        if b"%PDF-" not in stream.read(1024):
            raise ExtractionError("File extension is PDF but the PDF signature is missing")
    info = run_tool(["pdfinfo", str(path)], 20).decode("utf-8", errors="replace")
    found = re.search(r"^Pages:\s+(\d+)\s*$", info, re.M)
    if not found or not 1 <= int(found.group(1)) <= MAX_PAGES:
        raise ExtractionError(f"Page count is unavailable or exceeds {MAX_PAGES}")
    count = int(found.group(1))
    layout = temp / "layout.txt"
    layer_error = ""
    try:
        run_tool(["pdftotext", "-layout", "-enc", "UTF-8", str(path), str(layout)], 60)
        if layout.stat().st_size > MAX_TEXT_BYTES:
            raise ExtractionError("PDF text layer exceeds the text limit")
        chunks = layout.read_text(encoding="utf-8", errors="replace").split("\f")
        if len(chunks) == count + 1 and not chunks[-1].strip():
            chunks.pop()
        if len(chunks) != count:
            raise ExtractionError("Text layer could not be separated into original pages")
    except (ExtractionError, OSError) as exc:
        chunks = [""] * count
        layer_error = str(exc)
    pages = []
    for n, value in enumerate(chunks, 1):
        if enough_text(value):
            pages.append(Page(n, "text_layer", value.strip()))
            continue
        if not use_ocr:
            pages.append(Page(n, "unreadable", value.strip(), layer_error or "Sparse text; OCR disabled or unavailable"))
            continue
        prefix = temp / f"page-{n}"
        raster = prefix.with_suffix(".png")
        try:
            run_tool(["pdftoppm", "-f", str(n), "-l", str(n), "-singlefile", "-r", "200",
                      "-scale-to", str(MAX_SIDE), "-png", str(path), str(prefix)], 45)
            value_ocr = ocr_image(raster, language)
            pages.append(Page(n, "ocr" if enough_text(value_ocr) else "unreadable", value_ocr or value.strip(),
                              "OCR text must be compared with the original" if enough_text(value_ocr) else "OCR did not produce sufficient text"))
        except ExtractionError as exc:
            pages.append(Page(n, "unreadable", value.strip(), str(exc)))
        finally:
            raster.unlink(missing_ok=True)
    return pages


def image_pages(path: Path, temp: Path, use_ocr: bool, language: str) -> list[Page]:
    if not use_ocr:
        raise ExtractionError("Image original requires local OCR")
    try:
        from PIL import Image, ImageOps
    except ImportError as exc:
        raise ExtractionError("Pillow is required for image originals") from exc
    pages = []
    with Image.open(path) as image:
        if image.format not in {"JPEG", "PNG", "TIFF"}:
            raise ExtractionError("Image format does not match the supported original formats")
        count = getattr(image, "n_frames", 1)
        if not 1 <= count <= MAX_PAGES:
            raise ExtractionError(f"Image page count exceeds {MAX_PAGES}")
        for n in range(count):
            image.seek(n)
            if image.width * image.height > MAX_IMAGE_PIXELS:
                raise ExtractionError("Scanned image exceeds the pixel limit")
            raster = temp / f"image-{n+1}.png"
            try:
                frame = ImageOps.exif_transpose(image).convert("RGB")
                frame.thumbnail((MAX_SIDE, MAX_SIDE))
                frame.save(raster)
                value = ocr_image(raster, language)
                pages.append(Page(n+1, "ocr" if enough_text(value) else "unreadable", value,
                                  "OCR text must be compared with the original" if enough_text(value) else "OCR did not produce sufficient text"))
            except ExtractionError as exc:
                pages.append(Page(n+1, "unreadable", "", str(exc)))
            finally:
                raster.unlink(missing_ok=True)
    return pages


HEADER_LABELS = {
    "supplier": r"(?:supplier|vendor)(?:\s+name)?",
    "invoice_number": r"(?:tax\s+)?(?:invoice|credit\s+note)\s*(?:number|no\.?|#)",
    "invoice_date": r"(?:invoice|credit\s+note)\s+date",
    "currency": r"currency",
    "document_kind": r"document\s+type",
    "invoice_total_ex_vat": r"(?:net\s+total|subtotal(?:\s+ex(?:cl\.?)?\s+vat)?|total\s+ex(?:cl\.?)?\s+vat)",
    "invoice_total_vat": r"(?:vat\s+total|total\s+vat)",
    "invoice_total_inc_vat": r"(?:invoice\s+total|grand\s+total|total\s+inc(?:l\.?)?\s+vat)",
    "registration": r"(?:vehicle\s+)?(?:registration|reg\.?)(?:\s+number)?",
    "make": r"(?:vehicle\s+)?make",
    "model": r"(?:vehicle\s+)?model",
}


def header_matches(line: str) -> list[tuple[str, str]]:
    out = []
    for field, pattern in HEADER_LABELS.items():
        matched = re.match(r"^\s*" + pattern + r"\s*:\s*(.+?)\s*$", line, re.I)
        if not matched:
            matched = re.match(r"^\s*" + pattern + r"\s{2,}(.+?)\s*$", line, re.I)
        if matched:
            out.append((field, matched.group(1)))
    if re.fullmatch(r"\s*(?:tax\s+)?invoice\s*", line, re.I):
        out.append(("document_kind", "invoice"))
    if re.fullmatch(r"\s*credit\s+note\s*", line, re.I):
        out.append(("document_kind", "credit_note"))
    return out


def header_candidates(pages: list[Page]) -> dict:
    out: dict[str, list[dict]] = {}
    for page in pages:
        for n, line in enumerate(page.text.splitlines(), 1):
            for field, value in header_matches(line):
                out.setdefault(field, []).append({"value": value, "page": page.number, "line": n, "method": page.method})
    return out


def numeric(raw: str, places: int = 2, *, percent: bool = False, currency: str | None = None,
            allow_currency: bool = True) -> str | None:
    raw = raw.strip()
    marker = re.match(r"^(EUR|GBP|USD|€|£)\s*", raw, re.I)
    if marker:
        code = {"€": "EUR", "£": "GBP"}.get(marker.group(1), marker.group(1).upper())
        if percent or not allow_currency or (currency and code != currency):
            return None
        raw = raw[marker.end():]
    if percent and raw.endswith("%"):
        raw = raw[:-1].rstrip()
    if re.fullmatch(r"-?\d{1,3}(?:,\d{3})+(?:\.\d+)?", raw):
        raw = raw.replace(",", "")
    if not re.fullmatch(rf"-?\d+(?:\.\d{{1,{places}}})?", raw):
        return None
    return raw


def invoice_date(raw: str) -> str | None:
    try:
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
            return date.fromisoformat(raw).isoformat()
        match = re.fullmatch(r"(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})", raw)
        if match:
            d, m, y = map(int, match.groups())
            # Do not silently choose day/month order for ambiguous short dates.
            if d > 12:
                return date(y, m, d).isoformat()
            if m > 12:
                return date(y, d, m).isoformat()
    except ValueError:
        return None
    return None


def normalize_header(field: str, raw: str) -> str | None:
    if field.startswith("invoice_total_"):
        return numeric(raw)
    if field == "invoice_date":
        return invoice_date(raw)
    if field == "currency":
        return raw.upper() if re.fullmatch(r"[A-Za-z]{3}", raw) else None
    if field == "document_kind":
        key = re.sub(r"\s+", "_", raw.strip().lower())
        return key if key in {"invoice", "credit_note"} else None
    return raw.strip() or None


# This deliberately narrow table adapter supports explicitly labelled columns.
# Real supplier-specific templates must be checked against their original files.
TABLE_COLUMNS = {
    "type": "line_type", "line type": "line_type", "description": "description", "part description": "description",
    "part no": "part_number", "part number": "part_number", "qty": "quantity", "quantity": "quantity",
    "unit ex vat": "unit_ex_vat", "unit excl vat": "unit_ex_vat", "vat rate": "vat_rate", "vat %": "vat_rate",
    "line ex vat": "line_ex_vat", "line excl vat": "line_ex_vat", "line vat": "line_vat", "line inc vat": "line_inc_vat",
    "line incl vat": "line_inc_vat", "registration": "registration", "reg": "registration", "make": "make", "model": "model",
    "year": "vehicle_year", "rrp": "recommended_retail", "rrp ex vat": "rrp_ex_vat", "rrp inc vat": "rrp_inc_vat",
}
REQUIRED_COLUMNS = {"line_type", "description", "quantity", "unit_ex_vat", "vat_rate", "line_ex_vat", "line_vat", "line_inc_vat"}
LINE_TYPES = {"part", "surcharge", "delivery", "labour", "overhead", "discount", "other"}


def split_columns(line: str) -> list[str]:
    return re.split(r"\s{2,}", line.strip()) if line.strip() else []


def table_rows(page: Page, currency: str | None = None) -> tuple[list[dict], str | None]:
    columns = None
    rows = []
    for n, line in enumerate(page.text.splitlines(), 1):
        if not line.strip():
            continue
        cells = split_columns(line)
        keys = [TABLE_COLUMNS.get(re.sub(r"\s+", " ", x.lower().replace(".", ""))) for x in cells]
        if all(keys) and REQUIRED_COLUMNS.issubset(keys) and len(keys) == len(set(keys)):
            columns = keys
            continue
        if columns is None:
            continue
        if header_matches(line):
            break
        if len(cells) != len(columns):
            return [], f"Page {page.number}, line {n}: unsupported table row layout"
        raw = dict(zip(columns, cells))
        kind = raw["line_type"].strip().lower()
        if kind == "parts":
            kind = "part"
        if kind not in LINE_TYPES:
            return [], f"Page {page.number}, line {n}: line type is not explicit"
        row = {"line_ref": f"page-{page.number}-line-{n}", "line_type": kind, "description": raw["description"]}
        for key in ("quantity", "unit_ex_vat", "vat_rate", "line_ex_vat", "line_vat", "line_inc_vat"):
            value = numeric(raw[key], 2 if key.startswith("line_") else 4,
                            percent=key == "vat_rate", currency=currency,
                            allow_currency=key not in {"quantity", "vat_rate"})
            if value is None:
                return [], f"Page {page.number}, line {n}: unclear {key}"
            row[key] = value
        for key in ("part_number", "registration", "make", "model"):
            if key in raw:
                row[key] = raw[key]
        if "vehicle_year" in raw and re.fullmatch(r"\d{4}", raw["vehicle_year"]):
            row["vehicle_year"] = int(raw["vehicle_year"])
        rrp_cols = [k for k in ("recommended_retail", "rrp_ex_vat", "rrp_inc_vat") if k in raw]
        if len(rrp_cols) > 1:
            return [], f"Page {page.number}, line {n}: multiple retail price columns"
        if rrp_cols:
            k = rrp_cols[0]
            value = numeric(raw[k], 4, currency=currency)
            if value is None:
                return [], f"Page {page.number}, line {n}: unclear retail price"
            row["recommended_retail"] = value
            if k != "recommended_retail":
                row["retail_vat_included"] = k == "rrp_inc_vat"
        rows.append(row)
    if not rows:
        return [], f"Page {page.number}: no supported explicitly labelled line table"
    return rows, None


def structured_candidate(pages: list[Page], filename: str, digest: str, source_system: str) -> tuple[dict | None, list[str], dict]:
    headers = header_candidates(pages)
    missing = []
    fields = {}
    required = ("supplier", "invoice_number", "invoice_date", "currency", "document_kind", "invoice_total_ex_vat", "invoice_total_vat", "invoice_total_inc_vat")
    for field in required:
        candidates = [normalize_header(field, item["value"]) for item in headers.get(field, [])]
        unique = set(candidates)
        if len(unique) != 1 or None in unique:
            missing.append(f"Missing or ambiguous printed field: {field}")
        else:
            fields[field] = next(iter(unique))
    if fields.get("currency"):
        for field in ("invoice_total_ex_vat", "invoice_total_vat", "invoice_total_inc_vat"):
            if any(numeric(item["value"], currency=fields["currency"]) is None for item in headers.get(field, [])):
                missing.append(f"Printed amount conflicts with currency: {field}")
    lines = []
    for page in pages:
        if page.method == "unreadable":
            missing.append(f"Page {page.number}: incomplete text evidence")
        else:
            parsed, reason = table_rows(page, fields.get("currency"))
            if reason:
                missing.append(reason)
            else:
                lines.extend(parsed)
    if not lines:
        missing.append("No complete line table was extracted")
    if len(lines) > 300:
        missing.append("Extracted table exceeds 300 lines; prepare a reviewed document separately")
    if missing:
        return None, missing, headers
    # This is the stable local file identity, not a purported Hubdoc or Xero document ID.
    return {**fields, "source_system": source_system, "source_document_id": "sha256:" + digest,
            "source_file_name": filename, "source_sha256": digest, "lines": lines}, [], headers


def summarize(records: list[dict]) -> dict:
    counts = {}
    for record in records:
        status = record["status"]
        counts[status] = counts.get(status, 0) + 1
    return {"entries": len(records), "statuses": counts,
            "structured_candidates": sum(bool(r.get("candidate")) for r in records)}


def write_candidate_batches(output: Path, records: list[dict]) -> list[dict]:
    # Match the validation screen's limits, leaving room for JSON formatting.
    batches: list[list[dict]] = []
    current: list[dict] = []
    lines = 0
    size = 0
    for record in records:
        candidate = record.get("candidate")
        if not candidate:
            continue
        item_size = len(json.dumps(candidate, ensure_ascii=False, indent=2).encode("utf-8")) + 4096
        item_lines = len(candidate["lines"])
        if current and (len(current) >= 1000 or lines + item_lines > 10000 or size + item_size > 8 * 1024 * 1024):
            batches.append(current)
            current, lines, size = [], 0, 0
        current.append(candidate)
        lines += item_lines
        size += item_size
    if current:
        batches.append(current)
    files = []
    for i, batch in enumerate(batches, 1):
        name = f"extracted_candidates_{i:03d}.json"
        json_write(output / name, {"schema_version": 1, "invoices": batch})
        files.append({"file": name, "invoices": len(batch), "lines": sum(len(v["lines"]) for v in batch)})
    return files


def extract_batch(source: Path, output: Path, *, use_ocr: bool = True, language: str = "eng",
                  source_system: str = "hubdoc", resume: bool = False) -> dict:
    if source.is_symlink() or output.is_symlink():
        raise ExtractionError("Input or output root may not be a symbolic link")
    source, output = source.resolve(), output.resolve()
    if not source.exists():
        raise ExtractionError("Input does not exist")
    if source_system not in {"hubdoc", "manual_original"}:
        raise ExtractionError("Unsupported original-document source system")
    if source.is_dir() and output.is_relative_to(source):
        raise ExtractionError("Output must be outside the original-document directory")
    if source.is_file() and source.suffix.lower() not in {".zip", *SUPPORTED}:
        raise ExtractionError("Input must be a ZIP, directory, PDF or supported image")
    ocr_available = bool(use_ocr and shutil.which("tesseract") and shutil.which("pdftoppm"))
    if not all(shutil.which(x) for x in ("pdfinfo", "pdftotext")):
        raise ExtractionError("Poppler pdfinfo and pdftotext are required")
    settings = {"version": VERSION, "source": str(source), "ocr": ocr_available, "language": language, "source_system": source_system}
    manifest_path = output / "manifest.json"
    cache: dict[str, dict] = {}
    if output.exists():
        if not resume or not manifest_path.is_file():
            raise ExtractionError("Choose a new output directory, or resume a matching extraction")
        previous = json.loads(manifest_path.read_text(encoding="utf-8"))
        if previous.get("settings") != settings:
            raise ExtractionError("Saved extraction settings do not match this run")
        cache = {r["sha256"]: r for r in previous.get("records", []) if r.get("status") == "text_extracted" and r.get("sha256")}
    else:
        output.mkdir(parents=True, mode=0o700)
    evidence = output / "evidence"
    if evidence.is_symlink():
        raise ExtractionError("Evidence directory may not be a symbolic link")
    evidence.mkdir(exist_ok=True, mode=0o700)
    records: list[dict] = []
    seen: dict[str, dict] = {}
    seen_bytes = 0

    def checkpoint(candidate_batches=None) -> None:
        payload = {"settings": settings, "records": records, "summary": summarize(records),
                   "candidate_batches": candidate_batches or [], "completed": candidate_batches is not None}
        json_write(manifest_path, payload)

    def add(name: str, status: str, **fields) -> None:
        records.append({"source_file_name": name, "status": status, **fields})
        checkpoint()
        if len(records) % 25 == 0:
            print(f"Processed {len(records)} input entries", file=sys.stderr, flush=True)

    def process(name: str, expected_size: int, stream) -> None:
        nonlocal seen_bytes
        suffix = PurePosixPath(name).suffix.lower()
        if suffix not in SUPPORTED:
            add(name, "unsupported", reason="Not a supported PDF or scanned image; retained in original source")
            return
        if expected_size > MAX_FILE_BYTES or seen_bytes + expected_size > MAX_TOTAL_BYTES:
            add(name, "skipped", reason="Document or batch byte limit exceeded")
            return
        with tempfile.TemporaryDirectory(prefix="dz-invoice-") as temp_name:
            temp = Path(temp_name)
            local = temp / ("original" + suffix)
            try:
                digest, size = copy_limited(stream, local, min(MAX_FILE_BYTES, MAX_TOTAL_BYTES-seen_bytes))
                seen_bytes += size
                if size != expected_size:
                    raise ExtractionError("Original size differs from the declared file size")
            except (ExtractionError, OSError, RuntimeError, zipfile.BadZipFile) as exc:
                add(name, "failed", reason=f"Could not read original: {type(exc).__name__}")
                return
            if digest in seen:
                add(name, "duplicate_file", sha256=digest, size_bytes=size,
                    duplicate_of=seen[digest]["source_file_name"], reason="Identical original bytes; canonical record retained")
                return
            old = cache.get(digest)
            text_path = evidence / (digest + ".txt")
            cache_path = evidence / (digest + ".json")
            if text_path.is_symlink() or cache_path.is_symlink():
                add(name, "skipped", reason="Existing evidence path is a symbolic link")
                return
            if resume and cache_path.is_file():
                try:
                    saved = json.loads(cache_path.read_text(encoding="utf-8"))
                    if saved.get("settings") == settings and saved.get("record", {}).get("sha256") == digest:
                        old = saved["record"]
                except (OSError, ValueError, TypeError, AttributeError):
                    pass
            if old and text_path.is_file() and old.get("evidence_sha256") == sha256_file(text_path):
                item = {**old, "source_file_name": name, "size_bytes": size, "resumed": True}
                if item.get("candidate"):
                    item["candidate"] = {**item["candidate"], "source_file_name": name}
                records.append(item);seen[digest] = item;checkpoint()
                return
            try:
                pages = pdf_pages(local, temp, ocr_available, language) if suffix == ".pdf" else image_pages(local, temp, ocr_available, language)
                body = "\n\n".join(f"=== PAGE {p.number} | {p.method} ===\n{p.text}" for p in pages) + "\n"
                if len(body.encode("utf-8")) > MAX_TEXT_BYTES:
                    raise ExtractionError("Combined page evidence exceeds the text limit")
                private_text_write(text_path, body)
                candidate, reasons, headers = structured_candidate(pages, name, digest, source_system)
                status = "text_extracted" if all(p.method in {"text_layer", "ocr"} for p in pages) else "partial_text"
                add(name, status, sha256=digest, size_bytes=size, evidence_file="evidence/" + digest + ".txt",
                    evidence_sha256=sha256_file(text_path), pages=[{"page": p.number, "method": p.method, "warning": p.warning} for p in pages],
                    header_candidates=headers, candidate=candidate, structure_review=reasons,
                    original_verification="not_performed")
                seen[digest] = records[-1]
                if status == "text_extracted":
                    try:
                        json_write(cache_path, {"settings": settings, "record": records[-1]})
                    except OSError:
                        # The checkpoint already contains the evidence; cache failure must not duplicate the record.
                        pass
            except (ExtractionError, OSError, ValueError, RuntimeError) as exc:
                add(name, "failed", sha256=digest, size_bytes=size, reason=str(exc) if isinstance(exc, ExtractionError) else type(exc).__name__)
                seen[digest] = records[-1]

    checkpoint()
    if source.is_file() and source.suffix.lower() == ".zip":
        with zipfile.ZipFile(source) as archive:
            members = [r for r in archive.infolist() if not r.is_dir()]
            if len(members) > MAX_FILES:
                raise ExtractionError(f"ZIP contains more than {MAX_FILES} files; split the batch")
            for member in members:
                name = member.filename
                mode = member.external_attr >> 16
                if not safe_member_name(name) or stat.S_ISLNK(mode) or member.flag_bits & 1:
                    add(name, "skipped", reason="Unsafe path, symbolic link or encrypted archive member")
                    continue
                try:
                    with archive.open(member) as stream:
                        process(name, member.file_size, stream)
                except (OSError, RuntimeError, zipfile.BadZipFile, NotImplementedError) as exc:
                    add(name, "failed", reason=f"Archive member could not be opened: {type(exc).__name__}")
    else:
        paths = [source] if source.is_file() else sorted(p for p in source.rglob("*") if p.is_file() or p.is_symlink())
        if len(paths) > MAX_FILES:
            raise ExtractionError(f"Input contains more than {MAX_FILES} files; split the batch")
        for path in paths:
            name = path.name if source.is_file() else path.relative_to(source).as_posix()
            if path.is_symlink() or not path.is_file() or not safe_member_name(name):
                add(name, "skipped", reason="Symbolic link or unsupported input path")
                continue
            try:
                with path.open("rb") as stream:
                    process(name, path.stat().st_size, stream)
            except OSError as exc:
                add(name, "failed", reason=f"Input could not be opened: {type(exc).__name__}")
    candidate_batches = write_candidate_batches(output, records)
    checkpoint(candidate_batches)
    return {"settings": settings, "records": records, "summary": summarize(records),
            "candidate_batches": candidate_batches, "completed": True}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Original Hubdoc ZIP, directory, PDF or scan")
    parser.add_argument("output", type=Path, help="New local output directory (use --resume for a previous run)")
    parser.add_argument("--no-ocr", action="store_true", help="Use the PDF text layer only")
    parser.add_argument("--language", default="eng", help="Installed Tesseract language code")
    parser.add_argument("--source-system", choices=["hubdoc", "manual_original"], default="hubdoc")
    parser.add_argument("--resume", action="store_true", help="Reuse verified local text evidence from the same input and settings")
    args = parser.parse_args()
    try:
        result = extract_batch(args.source, args.output, use_ocr=not args.no_ocr, language=args.language,
                               source_system=args.source_system, resume=args.resume)
    except (ExtractionError, OSError, ValueError, zipfile.BadZipFile) as exc:
        print(f"Extraction stopped: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(result["summary"], indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
