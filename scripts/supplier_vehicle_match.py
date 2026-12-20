"""Read-only registration cross-reference for local supplier invoice review packets.

The archive is a second source, never original invoice evidence. No fuzzy matching,
vehicle fitment claims, packet modification, database access or financial posting.
"""
import argparse
import hashlib
import json
import re
from datetime import datetime
from pathlib import Path
from supplier_original_extract import strict_json, require, PATTERNS, MAX_JSON

MAX_ARCHIVE_ROWS = 100_000
MAX_REVIEW_LINES = 300
SOURCE = "public.vehicles"


def registration_key(value):
    """Only case, ordinary spaces and hyphens are interchangeable."""
    if not isinstance(value, str) or len(value) > 80:
        return None
    trimmed = value.strip(" ")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 -]*[A-Za-z0-9]", trimmed):
        return None
    key = re.sub(r"[ -]", "", trimmed).upper()
    if not 2 <= len(key) <= 20 or not re.search("[A-Z]", key) or not re.search("[0-9]", key):
        return None
    return key


def label_key(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 180:
        return None
    return " ".join(value.split()).casefold()


def valid_year(value):
    return type(value) is int and 1900 <= value <= 2100


def read_snapshot(snapshot):
    require(isinstance(snapshot, dict) and snapshot.get("schema_version") == 1
            and snapshot.get("source") == SOURCE, "Unexpected vehicle source")
    rows = snapshot.get("vehicles")
    require(isinstance(rows, list) and len(rows) <= MAX_ARCHIVE_ROWS
            and type(snapshot.get("row_count")) is int and snapshot["row_count"] == len(rows),
            "Incomplete or oversized vehicle snapshot")
    timestamp = snapshot.get("generated_at")
    try:
        require(isinstance(timestamp, str) and datetime.fromisoformat(
            timestamp.replace("Z", "+00:00")).utcoffset() is not None, "Missing snapshot timestamp")
    except (ValueError, AttributeError):
        raise ValueError("Invalid snapshot timestamp") from None
    result = {}
    counts = {"rows": len(rows), "unusable_registration": 0, "duplicate_keys": 0,
              "unique_complete_keys": 0}
    allowed = {"registration", "make", "model", "year"}
    for row in rows:
        require(isinstance(row, dict) and set(row) == allowed,
                "Unexpected vehicle fields; export only registration/make/model/year")
        require(all(row[k] is None or isinstance(row[k], str) for k in ("registration", "make", "model")),
                "Malformed archived vehicle fields")
        key = registration_key(row["registration"])
        if key is None:
            counts["unusable_registration"] += 1
            continue
        result.setdefault(key, []).append(row)
    for group in result.values():
        if len(group) > 1:
            counts["duplicate_keys"] += 1
        elif label_key(group[0]["make"]) and label_key(group[0]["model"]):
            counts["unique_complete_keys"] += 1
    return result, counts


def lookup(index, registration, printed=None):
    """Candidate status only. Duplicate keys always hold, even identical rows."""
    key = registration_key(registration)
    base = {"normalized_registration": key, "status": None,
            "archive_candidate": None, "review_required": True, "fitment_verified": False}
    if not key:
        return dict(base, status="held_invalid_registration")
    candidates = index.get(key, [])
    if not candidates:
        return dict(base, status="held_no_archive_match")
    if len(candidates) != 1:
        return dict(base, status="held_ambiguous_archive_key", candidate_count=len(candidates))
    candidate = candidates[0]
    base["archive_candidate"] = {**candidate, "source": SOURCE}
    if not label_key(candidate["make"]) or not label_key(candidate["model"]):
        return dict(base, status="held_incomplete_archive_vehicle")
    if candidate["year"] is not None and not valid_year(candidate["year"]):
        return dict(base, status="held_invalid_archive_year")
    if printed is None:
        return dict(base, status="unreviewed_registration_candidate")
    conflicts = []
    missing = []
    for field in ("make", "model"):
        p = label_key(printed.get(field))
        if p is None:
            missing.append(field)
        elif p != label_key(candidate[field]):
            conflicts.append(field)
    year = printed.get("year")
    archive_year_missing = False
    if year is not None:
        if not valid_year(year):
            conflicts.append("year")
        elif candidate["year"] is None:
            archive_year_missing = True
        elif year != candidate["year"]:
            conflicts.append("year")
    if conflicts:
        return dict(base, status="held_vehicle_conflict", conflicting_fields=conflicts,
                    missing_printed_fields=missing)
    if archive_year_missing:
        return dict(base, status="held_archive_year_missing", missing_printed_fields=missing)
    if missing:
        return dict(base, status="candidate_missing_printed_vehicle_labels",
                    missing_printed_fields=missing)
    return dict(base, status="candidate_agrees_with_printed_vehicle")


def evidence_for(packet, evidence):
    """Require the exact page/line and text from the packet transcript."""
    if not isinstance(evidence, dict) or type(evidence.get("page")) is not int \
            or type(evidence.get("line")) is not int or not isinstance(evidence.get("text"), str):
        return None
    matches = [
        line["text"] for page in packet.get("transcript", []) if page.get("page") == evidence["page"]
        for line in page.get("lines", []) if line.get("line") == evidence["line"]
    ]
    return evidence if matches == [evidence["text"]] else None


def registration_observed(value, evidence):
    """Require the normalized value in a bounded source span, not just any reference."""
    if not evidence or not registration_key(value):
        return False
    # Match the original value's character sequence with optional space/hyphen
    # separators, but reject adjacency to another alphanumeric token.
    key = registration_key(value)
    labelled = PATTERNS["registration"].fullmatch(evidence["text"])
    if labelled:
        return registration_key(labelled.group(1)) == key
    pattern = r"(?<![A-Za-z0-9])" + r"[ -]*".join(re.escape(c) for c in key) + r"(?![A-Za-z0-9])"
    # Unlabelled/table evidence stays conservative: single separator followed
    # by additional plate-like characters is an ambiguous longer token.
    matches = list(re.finditer(pattern, evidence["text"], flags=re.ASCII | re.I))
    if len(matches) != 1:
        return False
    match = matches[0]
    before, after = evidence["text"][:match.start()], evidence["text"][match.end():]
    return not (re.search(r"[A-Za-z0-9][ -]$", before) or
                re.match(r"[ -][A-Za-z0-9]", after))


def label_observed(value, evidence):
    if not evidence or label_key(value) is None:
        return False
    key = label_key(value)
    return re.search(r"(?<!\w)" + re.escape(key) + r"(?!\w)", label_key(evidence["text"]) or "") is not None


def packet_report(packet, snapshot):
    index, counts = read_snapshot(snapshot)
    require(packet.get("schema_version") == 1 and packet.get("status") == "needs_original_review"
            and packet.get("financial_rows_written") == 0, "Not an unposted original review packet")
    review = packet.get("review")
    require(isinstance(review, dict), "Review object missing")
    fields = packet.get("field_candidates", {})
    hints = fields.get("registration", [])
    require(isinstance(hints, list) and len(hints) <= 2000, "Invalid registration hint list")
    results = []
    for i, hint in enumerate(hints):
        e = evidence_for(packet, hint.get("evidence"))
        value = hint.get("value")
        if not registration_observed(value, e):
            result = {"status": "held_registration_evidence_missing", "review_required": True}
        else:
            result = lookup(index, value)
        results.append({"origin": "unreviewed_document_label", "hint_index": i,
                        "registration_as_printed": value, "invoice_evidence": e, **result})
    lines = review.get("lines", [])
    require(isinstance(lines, list) and len(lines) <= MAX_REVIEW_LINES, "Invalid review lines")
    field_evidence = review.get("field_evidence", {})
    require(isinstance(field_evidence, dict), "Invalid review evidence")
    for i, line in enumerate(lines):
        require(isinstance(line, dict), "Invalid line")
        if line.get("line_type") != "part":
            continue
        prefix = f"lines.{i}."
        e = evidence_for(packet, field_evidence.get(prefix+"registration"))
        value = line.get("registration")
        if review.get("original_visually_checked") is not True:
            result = {"status": "held_visual_review_required", "review_required": True}
        elif not registration_observed(value, e):
            result = {"status": "held_registration_evidence_missing", "review_required": True}
        else:
            printed = {}
            missing_evidence = []
            evidence_map = {"registration": e}
            for field in ("make", "model", "vehicle_year"):
                selected = line.get(field)
                if selected is None or selected == "":
                    continue
                ev = evidence_for(packet, field_evidence.get(prefix+field))
                if not label_observed(str(selected), ev):
                    missing_evidence.append(field)
                else:
                    printed["year" if field == "vehicle_year" else field] = selected
                    evidence_map[field] = ev
            result = lookup(index, value, printed)
            result["printed_field_evidence"] = evidence_map
            if missing_evidence:
                result["underlying_lookup_status"] = result["status"]
                result["status"] = "held_printed_vehicle_evidence_missing"
                result["missing_evidence_fields"] = missing_evidence
        results.append({"origin": "reviewed_part_line", "line_index": i, "line_ref": line.get("line_ref"),
                        "registration_as_printed": value, "invoice_evidence": e, **result})
    return {"schema_version": 1, "status": "review_candidates_only",
            "source": SOURCE, "snapshot_generated_at": snapshot["generated_at"],
            "archive_counts": counts, "results": results,
            "no_registration_candidates": not results,
            "financial_rows_written": 0, "vehicle_rows_written": 0,
            "original_packet_modified": False,
            "limitations": ["Archive identity is a separate dated snapshot; no fitment proof.",
                            "OCR and selected invoice data need human visual checking.",
                            "Archive make/model/year do not replace invoice-only source evidence."]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("review_packet", type=Path)
    parser.add_argument("vehicle_snapshot", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        require(not args.output.exists() and not args.output.is_symlink(),
                "Refusing to overwrite an existing file")
        # Parse a fixed byte snapshot and check inputs did not change.
        paths = (args.review_packet, args.vehicle_snapshot)
        require(all(p.is_file() and p.stat().st_size <= MAX_JSON for p in paths),
                "Missing or oversized local input")
        before = [hashlib.sha256(p.read_bytes()).hexdigest() for p in paths]
        report = packet_report(strict_json(paths[0]), strict_json(paths[1]))
        require(before == [hashlib.sha256(p.read_bytes()).hexdigest() for p in paths],
                "Input changed during matching")
        report["review_packet_sha256"], report["vehicle_snapshot_sha256"] = before
        with args.output.open("x", encoding="utf-8") as file:
            json.dump(report, file, ensure_ascii=False, indent=2)
        print(json.dumps({"candidates": len(report["results"]),
                          "held": sum(x["status"].startswith("held") for x in report["results"]),
                          "financial_rows_written": 0, "vehicle_rows_written": 0}))
    except (OSError, ValueError, TypeError, KeyError) as exc:
        parser.exit(2, f"Vehicle matching held: {exc}\n")


if __name__ == "__main__":
    main()
