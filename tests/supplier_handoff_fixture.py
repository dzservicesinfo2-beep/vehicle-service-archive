"""Generate an entirely fictional invoice, original-review packet and vehicle snapshot."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile

from reportlab.pdfgen import canvas

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
from supplier_original_extract import scan
from supplier_prepare_staging import prepare_batch

ID="00000000-0000-4000-8000-000000000091"
PRINTED=[
 ("kind","Tax Invoice"),("supplier","Supplier: Synthetic Parts Ltd"),
 ("invoice_number","Invoice Number: HANDOFF-001"),("invoice_date","Invoice Date: 2026-11-02"),
 ("currency","Currency: EUR"),("invoice_total_ex_vat","Net Total: 120.00"),
 ("invoice_total_vat","VAT Total: 25.70"),("invoice_total_inc_vat","Gross Total: 145.70"),
 ("description","Part Description: Synthetic brake bearing"),("part_number","Part Number: SYN-BEAR-01"),
 ("quantity","Quantity: 2"),("unit_ex_vat","Unit Net: 50.00"),("vat_rate","VAT Rate: 23"),
 ("line_ex_vat","Line Net: 100.00"),("line_vat","Line VAT: 23.00"),("line_inc_vat","Line Gross: 123.00"),
 ("registration","Registration: 152-D-12345"),("make","Vehicle Make: Ford"),
 ("model","Vehicle Model: Transit"),("vehicle_year","Vehicle Year: 2015"),
 ("recommended_retail","RRP: 70.00"),("retail_vat_included","RRP VAT Basis: inclusive"),
 ("description","Description: Delivery charge"),("quantity","Quantity: 1"),
 ("unit_ex_vat","Unit Net: 20.00"),("vat_rate","VAT Rate: 13.5"),
 ("line_ex_vat","Line Net: 20.00"),("line_vat","Line VAT: 2.70"),("line_inc_vat","Line Gross: 22.70"),
]


def create_fixture(root):
    root=Path(root)
    originals=root/"originals";originals.mkdir()
    original=originals/"synthetic.pdf"
    pdf=canvas.Canvas(str(original),invariant=True)
    for i,(_,printed) in enumerate(PRINTED):
        pdf.drawString(35,800-i*24,printed)
    pdf.save()
    source=original.read_bytes()
    doc={"xero_invoice_id":ID,"supplier":"Synthetic Parts Ltd","invoice_number":"HANDOFF-001",
         "invoice_date":"2026-11-02","currency":"EUR","register_gross":"145.70",
         "source_file_name":original.name,"source_file_bytes":len(source),
         "source_sha256":hashlib.sha256(source).hexdigest(),"source_format":"pdf",
         "link_basis":"operator_selected_unverified","original_reviewed":False}
    manifest={"schema_version":1,"supplier":doc["supplier"],"month":"2026-11","batch_number":1,
              "source_coverage":"unverified","documents":[doc],"financial_rows_written":0,
              "original_reviewed":False,"unassigned_files":0}
    manifest_file=root/"manifest.json";manifest_file.write_text(json.dumps(manifest))
    reviews=root/"reviews";scan(manifest_file,originals,reviews)
    packet_path=reviews/(ID+".review.json")
    packet=json.loads(packet_path.read_text())
    review=packet["review"];review["original_visually_checked"]=True
    invoice={"supplier":doc["supplier"],"invoice_number":doc["invoice_number"],
             "invoice_date":doc["invoice_date"],"currency":"EUR","document_kind":"invoice",
             "invoice_total_ex_vat":"120.00","invoice_total_vat":"25.70","invoice_total_inc_vat":"145.70"}
    part={"line_ref":"part-1","line_type":"part","description":"Synthetic brake bearing","part_number":"SYN-BEAR-01",
          "quantity":"2","unit_ex_vat":"50.00","vat_rate":"23","line_ex_vat":"100.00","line_vat":"23.00",
          "line_inc_vat":"123.00","registration":"152-D-12345","make":"Ford","model":"Transit",
          "vehicle_year":2015,"recommended_retail":"70.00","retail_vat_included":True}
    delivery={"line_ref":"charge-2","line_type":"delivery","description":"Delivery charge","quantity":"1",
              "unit_ex_vat":"20.00","vat_rate":"13.5","line_ex_vat":"20.00","line_vat":"2.70","line_inc_vat":"22.70"}
    review["invoice"]=invoice;review["lines"]=[part,delivery]
    all_evidence={line["text"].strip():{"page":page["page"],"line":line["line"],"text":line["text"]}
                  for page in packet["transcript"] for line in page["lines"]}
    # Exact labelled source lines written above; classification is a reviewer decision.
    for field, printed in PRINTED[:8]:
        review["field_evidence"]["invoice."+("document_kind" if field=="kind" else field)]=all_evidence[printed]
    for i, printed_rows in enumerate((PRINTED[8:22],PRINTED[22:])):
        for field,printed in printed_rows:
            review["field_evidence"][f"lines.{i}.{field}"]=all_evidence[printed]
        review["field_evidence"][f"lines.{i}.line_type"]=review["field_evidence"][f"lines.{i}.description"]
    packet_path.write_text(json.dumps(packet))
    snapshot={"schema_version":1,"source":"public.vehicles","generated_at":"2026-12-19T10:00:00Z",
              "row_count":1,"vehicles":[{"registration":"152D12345","make":"Ford","model":"Transit","year":2015}]}
    snapshot_path=root/"vehicles.json";snapshot_path.write_text(json.dumps(snapshot))
    return {"manifest":manifest_file,"originals":originals,"reviews":reviews,
            "packet":packet_path,"snapshot":snapshot_path,"original":original,
            "documents":[{"xero_invoice_id":ID,"supplier":doc["supplier"],
              "invoice_number":doc["invoice_number"],"invoice_date":doc["invoice_date"],"currency":"EUR",
              "invoice_total":145.70,"xero_status":"AUTHORISED","import_status":"awaiting_original",
              "possible_duplicate":False,"needs_reconciliation":False}]}


if __name__=="__main__":
    with tempfile.TemporaryDirectory() as directory:
        root=Path(directory);f=create_fixture(root);out=root/"out"
        receipt=prepare_batch(f["manifest"],f["originals"],f["reviews"],f["snapshot"],out)
        if receipt["prepared"]!=1:
            raise RuntimeError(json.dumps(receipt))
        print(json.dumps({"batch":json.loads((out/"import-validation-batch.json").read_text()),
                          "documents":f["documents"],"receipt":receipt}))
