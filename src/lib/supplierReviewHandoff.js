// Consistency check for the offline handoff metadata, not trusted evidence.
// No original or vehicle authentication is claimed; the existing server checks and
// original-review/posting gate are always independent.
const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v)
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v)
const issue=message=>({severity:'error',code:'offline_handoff_inconsistent',message})
const stageDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v)&&Number.isFinite(Date.parse(v))
const same=(a,b)=>a===b
export function validateSupplierHandoff(batch,documents){
  if(!Object.prototype.hasOwnProperty.call(batch,'review_handoff'))return {issues:[],summary:null}
  const h=batch.review_handoff, fail=message=>({issues:[issue(message)],summary:null})
  if(!object(h)||h.schema_version!==1||h.workflow!=='offline_original_vehicle_review'||h.source_coverage!=='unverified'||h.original_verified_on_server!==false||h.financial_rows_written!==0||!Array.isArray(h.invoice_evidence)||h.invoice_evidence.length!==batch.invoices.length||batch.invoices.length>50)
    return fail('Offline handoff header or invoice count is invalid. Recreate the local review batch.')
  const ids=new Map(), seen=new Set(), sourceHashes=new Set(), packetHashes=new Set()
  for(const d of documents){
    const id=typeof d?.xero_invoice_id==='string'?d.xero_invoice_id.toLowerCase():''
    if(!id)continue
    if(ids.has(id))return fail('Register snapshot contains duplicate record IDs. Refresh before staging.')
    ids.set(id,d)
  }
  let snapshotHash=null,snapshotTime=null,parts=0
  for(let i=0;i<batch.invoices.length;i++){
    const r=batch.invoices[i],e=h.invoice_evidence[i]
    if(!object(r)||!object(e)||!uuid(e.xero_invoice_id)||!hex(e.source_sha256)||!hex(e.review_packet_sha256)||!hex(e.archive_snapshot_sha256)||!stageDate(e.archive_generated_at)||
       r.source_system!=='manual_original'||r.source_document_id!=='xero-register:'+e.xero_invoice_id||!same(r.source_sha256,e.source_sha256)||
       seen.has(e.xero_invoice_id)||sourceHashes.has(e.source_sha256)||packetHashes.has(e.review_packet_sha256))
      return fail('An offline candidate does not match its register/file reference, or repeats evidence.')
    seen.add(e.xero_invoice_id);sourceHashes.add(e.source_sha256);packetHashes.add(e.review_packet_sha256)
    if(snapshotHash===null){snapshotHash=e.archive_snapshot_sha256;snapshotTime=e.archive_generated_at}
    if(snapshotHash!==e.archive_snapshot_sha256||snapshotTime!==e.archive_generated_at)return fail('Candidates use different archive snapshots. Prepare separate batches.')
    const d=ids.get(e.xero_invoice_id)
    if(!d||d.supplier!==r.supplier||d.invoice_number!==r.invoice_number||d.invoice_date!==r.invoice_date||d.currency!==r.currency||
       !['AUTHORISED','PAID'].includes(d.xero_status)||d.possible_duplicate!==false||d.needs_reconciliation!==false||!['awaiting_original','review'].includes(d.import_status))
      return fail('The linked supplier-register record changed, is ineligible, or needs review. Refresh records and reconcile before staging.')
    if(!Array.isArray(r.lines)||!Array.isArray(e.part_lines))return fail('Missing part-line handoff references.')
    const partRefs=r.lines.filter(x=>x?.line_type==='part').map(x=>x.line_ref)
    if(!partRefs.length||new Set(partRefs).size!==partRefs.length||e.part_lines.length!==partRefs.length)
      return fail('Part-line counts in the offline handoff do not agree.')
    for(let j=0;j<partRefs.length;j++){
      const p=e.part_lines[j]
      if(!object(p)||typeof partRefs[j]!=='string'||p.line_ref!==partRefs[j]||p.status!=='candidate_agrees_with_printed_vehicle')
        return fail('A part is missing its corresponding reported archive comparison. Review locally.')
    }
    parts+=partRefs.length
  }
  return {issues:[],summary:{invoices:batch.invoices.length,partLines:parts,archiveGeneratedAt:snapshotTime}}
}
