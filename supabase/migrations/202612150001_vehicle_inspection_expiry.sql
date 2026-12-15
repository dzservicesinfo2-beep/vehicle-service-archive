-- Additive migration: preserve all existing vehicles and historical VIN values.
-- Run on the Supabase project used by portal.dzservices.ie before releasing the UI.
BEGIN;
ALTER TABLE public.vehicles
  ADD COLUMN IF NOT EXISTS inspection_type text,
  ADD COLUMN IF NOT EXISTS inspection_expiry_date date;
ALTER TABLE public.vehicles
  ADD CONSTRAINT vehicles_inspection_type_valid CHECK (inspection_type IS NULL OR inspection_type IN ('NCT', 'CVRT')),
  ADD CONSTRAINT vehicles_inspection_expiry_requires_type CHECK (inspection_expiry_date IS NULL OR inspection_type IS NOT NULL);
COMMIT;
NOTIFY pgrst, 'reload schema';
