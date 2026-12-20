"""Conservative, read-only hints for a photographed Advanced Autoparts table.

The cropped OCR pass is supplemental. It can miss long tables and continuation
lines. Keep full transcripts, source bytes and human review separate.
"""
import io
import re
import subprocess
from decimal import Decimal, ROUND_HALF_UP

HEADER = re.compile(r"Part\s*No\s+Description[ .]+Locn\s+RRP\s+VAT%\s+Nett\s+Ext\b", re.I)
ROW = re.compile(
    r"^[ |]*(?P<quantity>[1-9]\d{0,4})\s+(?P<part_number>[A-Z0-9][A-Z0-9./-]{1,39})\s+"
    r"(?P<description>.{1,200}?)\s+(?P<rrp>\d{1,7}\.\d{2})\s+"
    r"(?P<rate>\d{1,2}\.\d{2})\s+(?P<unit>\d{1,7}\.\d{2})\s+"
    r"(?P<net>\d{1,8}\.\d{2})(?:\s+(?:[^\d\s+-]{1,8}|\(-?\d{1,6}\)))?\s*$", re.ASCII)
MARKER = re.compile(r"\bComing\s+Back\s+\d{1,2}\.\d{2}\s+0\.00\s+0\.00(?:\s|$)", re.I)


def table_hint(lines, gross, method):
    rows, markers, issues = [], [], []
    active = False
    for line in lines:
        raw = line["text"]
        if HEADER.search(raw):
            active = True
            continue
        if not active:
            continue
        if re.search(r"^\s*(?:\*{2,}|Code\s+Vat|Goods\s+€|Total\s+€)", raw, re.I):
            break
        if MARKER.search(raw):
            markers.append(line)
            continue
        match = ROW.fullmatch(raw)
        if not match:
            if re.search(r"\d[.,]\d{2}\b|^\s*\d+\s+\w+", raw):
                issues.append(line)
            continue
        fields = match.groupdict()
        net = Decimal(fields["net"])
        if (net <= 0 or int(fields["quantity"]) * Decimal(fields["unit"]) != net
                or re.search(r"\b(?:credit|discount|return|coming back)\b", fields["description"], re.I)):
            issues.append(line)
            continue
        rows.append({**fields, "evidence": line, "rrp_vat_included": None})
    groups = {}
    for row in rows:
        rate = Decimal(row["rate"])
        groups[rate] = groups.get(rate, Decimal(0)) + Decimal(row["net"])
    net = sum(groups.values(), Decimal(0))
    tax = sum(((rate * amount / 100).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
               for rate, amount in groups.items()), Decimal(0))
    return {"method": method, "rows": rows, "zero_markers": markers,
            "unparsed_amounts": issues, "table_header_detected": active,
            "net": f"{net:.2f}", "calculated_vat": f"{tax:.2f}",
            "gross_matches_register": bool(rows) and net + tax == Decimal(gross),
            "review_required": True, "coverage_verified": False}


def photo_hints(data, pages, gross, max_pixels):
    from PIL import Image, ImageOps
    passes = [table_hint(pages[0]["lines"], gross, "full_page")]
    with Image.open(io.BytesIO(data)) as original:
        if original.width * original.height > max_pixels:
            return passes
        image = ImageOps.exif_transpose(original).convert("L")
        if not 1.15 <= image.height / image.width <= 1.65:
            return passes
        image = image.resize((2200, round(2200 * image.height / image.width)), Image.Resampling.LANCZOS)
        band = image.crop((0, int(image.height * .29), image.width, int(image.height * .49)))
        buf = io.BytesIO()
        band.info.clear()
        band.save(buf, format="PNG")
    result = subprocess.run(["tesseract", "stdin", "stdout", "-l", "eng", "--psm", "6"],
                            input=buf.getvalue(), capture_output=True, timeout=30, check=True)
    if len(result.stdout) > 100_000:
        raise ValueError("Unexpected table OCR size")
    lines = [{"line": i, "text": v} for i, v in
             enumerate(result.stdout.decode("utf-8", "replace").splitlines(), 1) if v.strip()]
    passes.append(table_hint(lines, gross, "photo_band_29_49"))
    return passes


def reference_warning(reference, pages):
    """Preserve both readings. Never change identity or merge register entries."""
    if not re.fullmatch(r"G[1I][0-9]{6}", reference):
        return None
    alternate = "G" + ("I" if reference[1] == "1" else "1") + reference[2:]
    found = [line for page in pages for line in page["lines"]
             if re.search(r"(?<![A-Z0-9])" + alternate + r"(?![A-Z0-9])", line["text"], re.I)]
    if found:
        return {"register": reference, "ocr_alternative": alternate, "evidence": found,
                "review_required": True}
    return None
