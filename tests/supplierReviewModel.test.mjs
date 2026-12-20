import {documentMonth,documentSummary,supplierOptions,monthOptions,filterSupplierDocuments,candidateSummary,filterCandidateReviews,reviewPage} from '../src/lib/supplierReviewModel.js'

import assert from 'node:assert/strict'
const a={xero_invoice_id:'1',invoice_date:'2026-07-20',invoice_number:'G1875579',supplier:'Advanced Autoparts',has_attachment:true,possible_duplicate:false,needs_reconciliation:false,import_status:'awaiting_original'}
const b={...a,xero_invoice_id:'2',invoice_date:'2026-11-02',invoice_number:'X7',supplier:'Other',has_attachment:false,possible_duplicate:true,needs_reconciliation:true,import_status:'review',original_reference:'paper 7'}
const c={...a,xero_invoice_id:'3',invoice_date:null,invoice_number:'G9',supplier:'Other'}
const docs=[a,b,c]
assert.deepEqual(documentSummary(docs),{total:3,attachmentReported:2,missingAttachment:1,possibleDuplicates:1,needsReconciliation:1,awaitingOriginal:2,markedReview:1})
assert.equal(documentSummary([]).total,0)
assert.deepEqual(supplierOptions(docs),['Advanced Autoparts','Other'])
assert.deepEqual(monthOptions(docs),['2026-11','2026-07'])
assert.equal(documentMonth('2026-02-31'),'')
assert.equal(documentMonth('2026-12-01'),'2026-12')
assert.equal(documentMonth(null),'')
assert.deepEqual(filterSupplierDocuments(docs,{supplier:'Other'}).map(x=>x.xero_invoice_id),['2','3'])
assert.deepEqual(filterSupplierDocuments(docs,{month:'2026-07'}),[a])
assert.deepEqual(filterSupplierDocuments(docs,{month:'unknown'}),[c])
assert.deepEqual(filterSupplierDocuments(docs,{status:'possible_duplicate'}),[b])
assert.deepEqual(filterSupplierDocuments(docs,{status:'needs_reconciliation'}),[b])
assert.deepEqual(filterSupplierDocuments(docs,{status:'no_attachment'}),[b])
assert.deepEqual(filterSupplierDocuments(docs,{status:'review'}),[b])
assert.deepEqual(filterSupplierDocuments(docs,{status:'awaiting_original'}),[a,c])
assert.deepEqual(filterSupplierDocuments(docs,{search:'PAPER 7'}),[b])
assert.deepEqual(filterSupplierDocuments(docs,{search:'g1875579'}),[a])
assert.deepEqual(filterSupplierDocuments(docs,{supplier:'Other',status:'awaiting_original'}),[c])
assert.deepEqual(filterSupplierDocuments(docs).map(x=>x.xero_invoice_id),['2','1','3'])
assert.deepEqual(reviewPage([1,2,3],2,2),{page:2,pageCount:2,rows:[3],from:3,to:3})
assert.equal(reviewPage([1],99).page,1)
assert.equal(reviewPage([]).from,0)
const p=[{id:'p1',supplier:'Advanced Autoparts',part_name:'Ball joint',registration:'241-D-12345',purchase_date:'2026-07-20'},{id:'p2',supplier:'Other',part_name:'Oil filter',registration:'221-C-42',purchase_date:'2026-08-01'}]
const reviews=[{purchase_id:'p1',status:'review_candidate',candidates:[{sale_id:'s1'}]},{purchase_id:'p2',status:'insufficient_evidence',candidates:[]}]
const summary=candidateSummary(reviews,[{id:'s1'},{id:'s2'}],[{sale_id:'s2'},{sale_id:'s2'},{sale_id:'missing'}])
assert.equal(summary.counts.review_candidate,1)
assert.equal(summary.counts.insufficient_evidence,1)
assert.equal(summary.salesWithLink,1)
assert.equal(summary.proposedPurchases,1)
assert.deepEqual(filterCandidateReviews(reviews,p,{registration:'241d12345'}),[reviews[0]])
assert.deepEqual(filterCandidateReviews(reviews,p,{search:'ball JOINT'}),[reviews[0]])
assert.deepEqual(filterCandidateReviews(reviews,p,{supplier:'Other'}),[reviews[1]])
assert.deepEqual(filterCandidateReviews(reviews,p,{status:'insufficient_evidence'}),[reviews[1]])
assert.deepEqual(filterCandidateReviews(reviews,p,{registration:'---'}),[])
assert.deepEqual(filterCandidateReviews([...reviews,{purchase_id:'missing',status:'review_candidate'}],p),reviews)
console.log('32 supplier register and matching review tests passed')

import { proposePartMatches } from '../src/lib/partMatchCandidates.js'
const purchase={id:'p',registration:'241-D-12345',part_name:'Ball joint',purchase_date:'2026-07-20',quantity:1,make:'Ford',model:'Transit',vehicle_year:2024,document_kind:'invoice',supplier:'Advanced Autoparts'}
const sale={id:'s',registration:'241D12345',part_name:'Ball joint',sale_date:'2026-07-24',quantity:1,make:'Ford',model:'Transit',vehicle_year:2024,document_kind:'invoice'}
const matched=proposePartMatches([purchase],[sale],[],30)
assert.equal(matched[0].status,'review_candidate')
assert.equal(matched[0].candidates[0].days_after_purchase,4)
assert.equal(candidateSummary(matched,[sale],[]).proposedPurchases,1)
assert.equal(proposePartMatches([{...purchase,registration:null}],[sale],[],30)[0].status,'insufficient_evidence')
assert.equal(proposePartMatches([purchase],[{...sale,quantity:2}],[],30)[0].status,'quantity_review')
assert.equal(proposePartMatches([purchase],[sale,{...sale,id:'s2'}],[],30)[0].status,'ambiguous')
assert.equal(proposePartMatches([purchase],[sale],[{purchase_id:'p',sale_id:'s'}],30)[0].status,'already_linked')
assert.equal(proposePartMatches([purchase],[{...sale,model:'Connect'}],[],30)[0].status,'no_candidate')
assert.equal(proposePartMatches([purchase],[{...sale,sale_date:'2026-09-10'}],[],30)[0].status,'no_candidate')
assert.equal(proposePartMatches([purchase],[{...sale,sale_date:'2026-09-10'}],[],60)[0].status,'review_candidate')
console.log('10 end-to-end candidate-model assertions passed')
