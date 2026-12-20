# DZ Services original supplier invoice extraction

## Current status

This is the offline preparation stage for the Hubdoc export. It extracts original-file
fingerprints and page text, and produces structured candidates only for an explicitly
labelled, supported invoice layout. It does **not** create purchase records, confirm
vehicle fitment, verify the original invoice visually, modify the supplier register,
or send documents to an external OCR service.

The original Hubdoc export is still needed. The Advanced Autoparts and other supplier
layouts must be calibrated against their real originals before claiming bulk line-item
extraction accuracy. Unsupported layouts are retained as page evidence for review.

## Local execution

Requirements: Python 3.10+; Poppler (`pdfinfo`, `pdftotext`, `pdftoppm`); local
Tesseract OCR with the English language installed; Pillow for image originals.
ReportLab is only needed for synthetic regression fixtures. These dependencies were
available in the development environment.

Run against an original export without extracting or modifying it manually:

```bash
python3 scripts/supplier_invoice_extract.py /path/to/Hubdoc-export.zip /path/to/extraction-output
```

Use a new private output directory outside the input directory. A single PDF/image
or directory is also supported. To resume an interrupted run with the same input path,
settings and output directory, append `--resume`. Cached page evidence is reused only
after matching the original SHA-256 and rechecking the evidence fingerprint. Use
`--no-ocr` only when intentionally limiting processing to a PDF text layer.

## Outputs

- `manifest.json`: inventory, original SHA-256, canonical/duplicate records, extraction
  status, page methods, printed header candidates and any unresolved layout issues.
  The `completed` flag distinguishes a checkpoint from a completed batch. Use the
  `candidate_batches` list to identify the current structured extraction outputs.
- `evidence/<sha256>.txt`: local layout-preserving PDF text or OCR output, separated
  by original page. Extracted line references correspond to this page evidence,
  not to coordinates on the original invoice. Cached metadata is stored separately
  beside the evidence for resumable processing.
- `extracted_candidates_001.json` (and further numbered files if needed): only complete
  supported structured candidates, ready for **Supplier Review → Import validation**.
  The local file hash is the source identifier; it is not a claimed Hubdoc or Xero ID.
  A candidate batch is not an approved import. If no supported table is found, the
  manifest and text evidence remain available; no empty candidate batch is produced.

Original PDFs and scans remain untouched. Identical original bytes are recorded as
duplicates without repeating OCR. Different files sharing an invoice number still
need accounting reconciliation in the validation stage. ZIP entries are streamed
into temporary files; archive paths and links are never used as extraction destinations.
Supported originals are PDFs, JPEGs, PNGs and TIFFs. Other entries are accounted for
but not parsed. Limits are 2,000 files, 48 MiB per file, 2 GiB processed bytes,
25 pages per document and bounded image/text sizes. Split larger exports into batches.

OCR runs only for pages with sparse text. A text layer may omit image-only content,
and neither OCR nor a successful arithmetic check guarantees correct extraction.
The initial adapter requires explicit invoice header fields and a labelled line table
with type, description, quantity, unit excluding VAT, VAT rate, line net, VAT and gross.
Missing or conflicting values and unknown layouts stay in review. It does not infer a
supplier name from a logo, ambiguous date order, part classification, vehicle identity,
retail price basis, or undocumented charges. No real supplier templates have yet been
verified. Keep all output private; it may contain customer and commercial information.

## Regression checks

```bash
python3 -m unittest discover -s tests -p test_supplier_invoice_extract.py -v
node tests/supplierExtractionBridge.test.mjs
```

The fixtures are synthetic digital and scanned invoices, not real customer data.
After receiving the original Hubdoc files, first calibrate supplier-specific extraction
against visually checked samples, run the full extraction, review unmatched/ambiguous
records and validate candidate batches before any separate authorised database import.
