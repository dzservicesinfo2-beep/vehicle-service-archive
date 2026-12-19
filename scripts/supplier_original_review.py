"""Validate reviewer-entered data against an offline original review packet.

A successful check means internally consistent review data only. It never approves
an original, posts to the database, or establishes vehicle fitment.
"""
import argparse
import json
import re
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from supplier_original_extract import strict_json, require, iso_day, monetary, LINE_TYPES

CENT = Decimal("0.01")
INVOICE_MONEY = ("invoice_total_ex_vat", "invoice_total_vat", "invoice_total_inc_vat")
LINE_MONEY = ("line_ex_vat", "line_vat", "line_inc_vat")


def decimal(value, places):
    require(isinstance(value, str) and re.fullmatch(r"[0-9]+(?:\.[0-9]{1," + str(places) + r"})?", value),
            "Use nonnegative decimal strings with supported precision")
    return Decimal(value)


def rounded(value):
    return value.quantize(CENT, rounding=ROUND_HALF_UP)


def text(value, maximum):
    require(isinstance(value, str) and value.strip() and len(value) <= maximum,
            "Missing or oversized text field")
    return value.strip()


def check_packet(packet):
    require(packet.get("status") == "needs_original_review" and packet.get("financial_rows_written") == 0,
            "Packet is held or is not an unposted review packet")
    source = packet["register_candidate"]
    review = packet["review"]
    require(review.get("original_visually_checked") is True, "Visual original review required")
    evidence = review.get("field_evidence")
    require(isinstance(evidence, dict), "Field evidence required")
    transcript = {(p["page"], line["line"]): line["text"]
                  for p in packet["transcript"] for line in p["lines"]}

    def ref(key):
        entry = evidence.get(key)
        require(isinstance(entry, dict) and type(entry.get("page")) is int
                and type(entry.get("line")) is int, "Missing evidence: " + key)
        actual = transcript.get((entry["page"], entry["line"]))
        require(actual is not None and actual == entry.get("text"), "Evidence mismatch: " + key)
        return actual

    # These citations establish transcript linkage, not semantic proof; reviewer
    # must compare each selected value to the actual invoice, not just OCR.
    invoice = review["invoice"]
    for field in ("supplier", "invoice_number", "invoice_date", "currency", *INVOICE_MONEY):
        ref("invoice." + field)
    for field in ("supplier", "invoice_number", "invoice_date", "currency"):
        require(invoice.get(field) == source.get(field), "Register identity mismatch: " + field)
    require(iso_day(invoice["invoice_date"]), "Invalid date")
    net, vat, gross = [decimal(invoice.get(k), 2) for k in INVOICE_MONEY]
    require(gross > 0 and net + vat == gross and gross == monetary(source["register_gross"]),
            "Invoice total does not reconcile to register")
    lines = review.get("lines")
    require(isinstance(lines, list) and 1 <= len(lines) <= 300, "Review each invoice line")
    refs, signatures = set(), set()
    sums = [Decimal(0), Decimal(0), Decimal(0)]
    part_count = 0
    for i, line in enumerate(lines):
        prefix = f"lines.{i}."
        line_ref = text(line.get("line_ref"), 180)
        require(line_ref not in refs, "Duplicate line reference")
        refs.add(line_ref)
        kind = line.get("line_type")
        require(kind in LINE_TYPES and kind not in ("other", "discount"),
                "Unclassified or discount line requires separate review")
        description = text(line.get("description"), 1000)
        for k in ("line_type", "description", "quantity", "unit_ex_vat", "vat_rate", *LINE_MONEY):
            ref(prefix + k)
        quantity = decimal(line.get("quantity"), 4)
        unit = decimal(line.get("unit_ex_vat"), 4)
        rate = decimal(line.get("vat_rate"), 4)
        ln, lv, lg = [decimal(line.get(k), 2) for k in LINE_MONEY]
        require(quantity > 0 and rate <= 100 and rounded(quantity * unit) == ln
                and rounded(ln * rate / 100) == lv and ln + lv == lg,
                "Line arithmetic failed: " + line_ref)
        require(not line.get("line_discount_ex_vat") or decimal(line["line_discount_ex_vat"], 2) == 0,
                "Discount requires separate review")
        if kind == "part":
            part_count += 1
            for key in ("registration", "make", "model"):
                text(line.get(key), 180)
                ref(prefix + key)
            require(unit == rounded(unit) and rate == rounded(rate)
                    and rounded(rounded(lg / quantity) * quantity) == lg,
                    "Part unit price cannot safely represent printed line totals")
            if line.get("part_number"):
                text(line["part_number"], 180)
                ref(prefix + "part_number")
            if line.get("vehicle_year") is not None:
                year = line["vehicle_year"]
                require(type(year) is int and 1900 <= year <= 2100, "Invalid vehicle year")
                ref(prefix + "vehicle_year")
            if line.get("recommended_retail") is not None:
                decimal(line["recommended_retail"], 2)
                require(type(line.get("retail_vat_included")) is bool, "Explicit RRP VAT basis required")
                ref(prefix + "recommended_retail")
                ref(prefix + "retail_vat_included")
            else:
                require(line.get("retail_vat_included") is None, "RRP basis without a price")
        else:
            require(all(line.get(k) is None for k in ("registration", "make", "model",
                     "vehicle_year", "recommended_retail", "retail_vat_included", "part_number")),
                    "Vehicle/part fields on non-part line")
        signature = (description.casefold(), str(line.get("part_number", "")).casefold(),
                     str(line.get("registration", "")).casefold(), quantity, ln, lv, lg)
        require(signature not in signatures, "Possible duplicate financial line")
        signatures.add(signature)
        for j, value in enumerate((ln, lv, lg)):
            sums[j] += value
    require(sums == [net, vat, gross], "All line totals must reconcile to invoice")
    require(part_count > 0, "No part lines, use separate non-parts process")
    return {"status": "locally_reconciled_needs_server_review", "parts": part_count,
            "lines": len(lines), "financial_rows_written": 0, "original_reviewed_on_server": False,
            "limitations": ["Transcript references are not proof of semantic field accuracy.",
                            "Source authenticity and vehicle fitment remain unverified.",
                            "No staging payload generated or transmitted."]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("review_packet", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(check_packet(strict_json(args.review_packet)), indent=2))
    except (ValueError, KeyError, TypeError, OSError) as exc:
        parser.exit(2, f"Review held: {exc}\n")


if __name__ == "__main__":
    main()
