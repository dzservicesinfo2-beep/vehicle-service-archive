"""Prepare a local, review-only extraction batch for the existing Import Validation UI.

Reverify manifest/original bytes, re-extract the original, reconcile printed values,
and independently cross-reference each part's printed vehicle against the archive.
No network/database writes, no original approval, no financial posting.
"""
import argparse
import hashlib
import json
import re
import subprocess
from collections import Counter
from decimal import Decimal
from pathlib import Path

from supplier_original_extract import (MAX_JSON, PATTERNS, strict_json, require,
    verified_documents, extract_pages, monetary, credit_evidence)
from supplier_original_review import (check_packet, decimal, rounded, INVOICE_MONEY, LINE_MONEY)
from supplier_vehicle_match import packet_report, read_snapshot, registration_key, evidence_for

MAX_VALUE = Decimal("100000000")
MAX_INVOICE_BYTES = 240000
MAX_BATCH_BYTES = 9_000_000
INVOICE_FIELDS = ("supplier","invoice_number","invoice_date","currency","document_kind",*INVOICE_MONEY)
LINE_FIELDS = ("line_ref","line_type","description","quantity","unit_ex_vat","vat_rate",
               *LINE_MONEY,"line_discount_ex_vat","registration","make","model","vehicle_year",
               "part_number","recommended_retail","retail_vat_included")
PLACEHOLDERS = {"unknown", "n/a", "not recorded", "-"}


def stable_json(path):
    path = Path(path)
    require(path.is_file() and not path.is_symlink() and path.stat().st_size <= MAX_JSON,
            "Missing, oversized or unsafe JSON input")
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    value = strict_json(path)
    require(hashlib.sha256(path.read_bytes()).hexdigest() == before, "JSON input changed")
    return value, before


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


def norm(value):
    return " ".join(value.split()).casefold() if isinstance(value, str) else ""


def observed_text(value, printed):
    v = norm(value)
    return bool(v and re.search(r"(?<!\w)" + re.escape(v) + r"(?!\w)", norm(printed)))


def observed_number(value, printed):
    # Explicit decimal/whole number or valid comma-separated thousands, not
    # inferred VAT, signed credits, or decimal-comma amounts.
    expected = Decimal(str(value))
    pattern = r"(?<![\w.,+-])(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\w.,])"
    return any(Decimal(m.group().replace(",", "")) == expected for m in re.finditer(pattern, printed))


def evidence_text(packet, key, expected_label=None):
    entry = evidence_for(packet, packet["review"]["field_evidence"].get(key))
    require(entry is not None, "Missing or conflicting transcript reference: " + key)
    printed = entry["text"]
    if expected_label:
        labels = [label for label, pattern in PATTERNS.items() if pattern.fullmatch(printed)]
        require(not labels or expected_label in labels, "Different explicit field label: " + key)
    return printed


def checked_decimal(value, places):
    n = decimal(value, places)
    require(len(value) <= 32 and n <= MAX_VALUE, "Currency or quantity exceeds server precision")
    return n


def verify_review_values(packet):
    review = packet["review"]
    invoice = review["invoice"]
    require(invoice.get("document_kind") == "invoice", "Explicit positive invoice review required")
    require(not credit_evidence(packet["transcript"]), "Possible credit requires separate reconciliation")
    document_text = evidence_text(packet, "invoice.document_kind")
    require(re.search(r"\binvoice\b", document_text, re.I) and not re.search(r"\bcredit\s+note\b", document_text, re.I),
            "Document kind evidence is not an invoice")
    for field in ("supplier", "invoice_number", "currency"):
        require(observed_text(invoice[field], evidence_text(packet, "invoice."+field, field)),
                "Printed identity value not found: " + field)
    require(len(invoice["supplier"]) <= 250 and len(invoice["invoice_number"]) <= 180,
            "Invoice identity exceeds server limits")
    day = invoice["invoice_date"]
    require(observed_text(day, evidence_text(packet,"invoice.invoice_date","invoice_date")) or
            observed_text(day[8:10]+"/"+day[5:7]+"/"+day[:4],
                          evidence_text(packet,"invoice.invoice_date","invoice_date")),
            "Printed invoice date not found")
    for field in INVOICE_MONEY:
        checked_decimal(invoice[field], 2)
        require(observed_number(invoice[field], evidence_text(packet,"invoice."+field,field)),
                "Printed amount not found: " + field)

    seen = set()
    for i, line in enumerate(review["lines"]):
        prefix = f"lines.{i}."
        require(observed_text(line["description"], evidence_text(packet,prefix+"description","description")),
                "Original line description not found")
        for field in ("quantity","unit_ex_vat","vat_rate",*LINE_MONEY):
            checked_decimal(line[field], 2 if field in LINE_MONEY else 4)
            require(observed_number(line[field], evidence_text(packet,prefix+field,field)),
                    "Printed line value not found: " + field)
        require(Decimal(line["quantity"]) <= Decimal("99999999.9999"), "Quantity exceeds database precision")
        if line.get("line_discount_ex_vat") is not None:
            checked_decimal(line["line_discount_ex_vat"],2)
            require(Decimal(line["line_discount_ex_vat"]) == 0, "Discount requires separate review")
        if line["line_type"] != "part":
            continue
        key = registration_key(line["registration"])
        require(key is not None and 5 <= len(key) <= 15, "Registration unsuitable for parts import")
        require(norm(line["make"]) not in PLACEHOLDERS and norm(line["model"]) not in PLACEHOLDERS,
                "Unidentified printed vehicle")
        quantity = Decimal(line["quantity"])
        unit_gross = rounded(Decimal(line["line_inc_vat"]) / quantity)
        require(Decimal(line["unit_ex_vat"]) > 0 and Decimal(line["line_ex_vat"]) > 0
                and unit_gross > 0 and unit_gross <= Decimal("9999999999.99"), "Positive part cost required")
        signature = (norm(line["description"]), norm(line.get("part_number")), key,
                     quantity, *(Decimal(line[k]) for k in LINE_MONEY))
        require(signature not in seen, "Repeated normalized part/amount signature")
        seen.add(signature)
        if line.get("part_number"):
            require(observed_text(line["part_number"], evidence_text(packet,prefix+"part_number","part_number")),
                    "Printed supplier part number not found")
        if line.get("recommended_retail") is not None:
            checked_decimal(line["recommended_retail"], 2)
            require(observed_number(line["recommended_retail"],
                        evidence_text(packet,prefix+"recommended_retail","recommended_retail")),
                    "Printed RRP not found")
            basis = evidence_text(packet,prefix+"retail_vat_included").casefold()
            inc = bool(re.search(r"\b(?:incl\.?\s*vat|including\s+vat|inclusive|vat\s+included)\b",basis))
            exc = bool(re.search(r"\b(?:excl\.?\s*vat|excluding\s+vat|exclusive|vat\s+excluded)\b",basis))
            require(inc != exc and line["retail_vat_included"] is inc, "Explicit matching RRP VAT basis required")


def bind_original(packet, doc, data):
    source = packet.get("register_candidate")
    require(isinstance(source,dict) and set(source) == set(doc), "Original manifest identity differs")
    for key in doc:
        if key == "register_gross":
            require(monetary(source[key]) == monetary(doc[key]), "Register gross changed")
        else:
            require(source[key] == doc[key], "Original manifest metadata changed")
    require(packet.get("schema_version") == 1 and packet.get("status") == "needs_original_review"
            and packet.get("source_coverage") == "unverified" and packet.get("financial_rows_written") == 0,
            "Not an unposted original review packet")
    require(packet.get("transcript") == extract_pages(data,doc["source_format"]),
            "Original transcript changed; re-extract and review the file")


def prepare_invoice(packet, doc, data, snapshot, packet_hash, snapshot_hash):
    bind_original(packet, doc, data)
    check_packet(packet)
    verify_review_values(packet)
    vehicle_report = packet_report(packet,snapshot)
    parts = [r for r in vehicle_report["results"] if r["origin"] == "reviewed_part_line"]
    expected = [line for line in packet["review"]["lines"] if line["line_type"] == "part"]
    require(len(parts) == len(expected) and bool(parts), "Missing independent part vehicle comparison")
    held = [r["status"] for r in parts if r["status"] != "candidate_agrees_with_printed_vehicle"]
    require(not held, "Vehicle comparison held: " + ",".join(sorted(set(held))))
    printed = packet["review"]["invoice"]
    invoice = {key: printed[key] for key in INVOICE_FIELDS}
    invoice.update(source_system="manual_original",
        source_document_id="xero-register:"+doc["xero_invoice_id"].lower(),
        source_file_name=doc["source_file_name"],source_sha256=doc["source_sha256"],
        lines=[{key: line[key] for key in LINE_FIELDS if key in line and line[key] is not None}
               for line in packet["review"]["lines"]])
    require(len(json_bytes(invoice)) <= MAX_INVOICE_BYTES, "Invoice exceeds staging size limit")
    evidence = {"xero_invoice_id":doc["xero_invoice_id"].lower(),
        "source_sha256":doc["source_sha256"],"review_packet_sha256":packet_hash,
        "archive_snapshot_sha256":snapshot_hash,"archive_generated_at":snapshot["generated_at"],
        "part_lines":[{"line_ref":line["line_ref"],"status":"candidate_agrees_with_printed_vehicle"}
                      for line in expected]}
    return invoice, evidence


def prepare_batch(manifest_path, originals, reviews, snapshot_path, output):
    manifest,_ = stable_json(manifest_path)
    snapshot,snapshot_hash = stable_json(snapshot_path)
    read_snapshot(snapshot)
    documents = verified_documents(manifest,originals)
    refs = Counter((norm(d["supplier"]),norm(d["invoice_number"])) for d,_ in documents)
    reviews=Path(reviews).resolve(strict=True)
    require(reviews.is_dir(), "Review directory missing")
    output=Path(output)
    require(not output.exists() and not output.is_symlink(), "Output directory already exists")
    invoices, evidence, summary = [], [], []
    for doc,data in documents:
        identity=doc["xero_invoice_id"].lower()
        packet_path=reviews/(identity+".review.json")
        try:
            require(refs[(norm(doc["supplier"]),norm(doc["invoice_number"]))]==1,
                    "Repeated supplier invoice reference in manifest")
            packet,packet_hash=stable_json(packet_path)
            invoice,link=prepare_invoice(packet,doc,data,snapshot,packet_hash,snapshot_hash)
            invoices.append(invoice);evidence.append(link)
            summary.append({"register_id":identity,"status":"prepared_for_import_validation"})
        except (ValueError, KeyError, TypeError, OSError, ArithmeticError, subprocess.SubprocessError) as exc:
            # Keep identifiers local. Never emit arbitrary transcript contents or file paths.
            summary.append({"register_id":identity,"status":"held",
                            "reason":str(exc)[:240] if isinstance(exc,ValueError) else type(exc).__name__})
    batch={"schema_version":1,"invoices":invoices,
           "review_handoff":{"schema_version":1,"workflow":"offline_original_vehicle_review",
               "source_coverage":"unverified","original_verified_on_server":False,
               "financial_rows_written":0,"invoice_evidence":evidence}}
    require(len(json_bytes(batch))<=MAX_BATCH_BYTES, "Prepared batch exceeds upload limit; split it")
    output.mkdir(mode=0o700,parents=True)
    result={"schema_version":1,"documents":summary,"prepared":len(invoices),
            "held":len(summary)-len(invoices),"financial_rows_written":0,"staging_rows_written":0}
    if invoices:
        with (output/"import-validation-batch.json").open("xb") as f:
            f.write(json_bytes(batch))
    with (output/"handoff-summary.json").open("xb") as f:
        f.write(json_bytes(result))
    return result


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    for name in ("manifest","originals","reviews","vehicle_snapshot","output"):
        parser.add_argument(name,type=Path)
    args=parser.parse_args()
    try:
        result=prepare_batch(args.manifest,args.originals,args.reviews,args.vehicle_snapshot,args.output)
        print(json.dumps({key:result[key] for key in ("prepared","held","financial_rows_written","staging_rows_written")}))
    except (OSError,ValueError,TypeError,KeyError) as exc:
        parser.exit(2,f"Preparation stopped: {exc}\n")


if __name__=="__main__":
    main()
