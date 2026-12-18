# Controlled supplier review and posting

Current state: review checkpoint implemented; final posting gate is OFF. Do not enable posting until an authenticated Data Centre user has tested the workflow using genuine original documents, and the complete atomic posting/rollback path has passed isolated integration testing.

The browser compares the selected original file with the staged SHA-256, then an authorized reviewer compares invoice identity, every printed line and all vehicle/price fields. The browser uploads only the fingerprint, filename, byte count and attestation, not the original itself. This is a reviewer attestation, not independent server-side verification.

Review and posting are separate. The posting RPC accepts only the staged ID and explicit confirmation, not arbitrary client purchase rows; it re-reads the immutable staged assessment, matching original-review receipt, current supplier register and existing purchase references. When enabled it posts positive part rows, saves supplier part number and register/stage provenance, updates the matched register to extracted, and writes the import receipt in a single transaction. Surcharges, discounts, credits and non-part lines are not posted as parts; no sales or labour records are changed. A retry of an already posted invoice returns the existing receipt and writes zero rows.

The gate is a private database setting, deliberately not changeable by the browser. The no-policy RLS advisory for that private control table is intentional (deny client access). Legacy purchase rows remain editable under their current policy, but reserved auto-import provenance is not writable by client roles. Correction/supersession of reviewed and imported invoices needs a separate reviewed workflow.

Verification so far: browser helper tests, database schema and permission checks, no-session RPC rejection, closed gate, and unchanged existing row counts. Real file review, signed-in API testing, concurrent writes, full posting and forced rollback still need integration testing. No actual original reviews or imports have been performed.
