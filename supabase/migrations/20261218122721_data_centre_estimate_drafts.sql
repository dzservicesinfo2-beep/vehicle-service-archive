CREATE TABLE public.data_centre_estimate_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  vehicle text NOT NULL DEFAULT '' CHECK (char_length(vehicle) <= 160),
  vat_rate text NOT NULL DEFAULT '' CHECK (char_length(vat_rate) <= 32),
  lines jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    jsonb_typeof(lines) = 'array'
    AND jsonb_array_length(lines) <= 100
    AND octet_length(lines::text) <= 256000
  ),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.data_centre_estimate_drafts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.data_centre_estimate_drafts FROM PUBLIC, anon, authenticated;
GRANT SELECT, DELETE ON public.data_centre_estimate_drafts TO authenticated;
GRANT INSERT (vehicle, vat_rate, lines), UPDATE (vehicle, vat_rate, lines)
  ON public.data_centre_estimate_drafts TO authenticated;

CREATE POLICY data_centre_estimate_owner_read ON public.data_centre_estimate_drafts
  FOR SELECT TO authenticated
  USING ((SELECT data_centre_private.can_access()) AND owner_user_id = (SELECT auth.uid()));
CREATE POLICY data_centre_estimate_owner_insert ON public.data_centre_estimate_drafts
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT data_centre_private.can_access()) AND owner_user_id = (SELECT auth.uid()));
CREATE POLICY data_centre_estimate_owner_update ON public.data_centre_estimate_drafts
  FOR UPDATE TO authenticated
  USING ((SELECT data_centre_private.can_access()) AND owner_user_id = (SELECT auth.uid()))
  WITH CHECK ((SELECT data_centre_private.can_access()) AND owner_user_id = (SELECT auth.uid()));
CREATE POLICY data_centre_estimate_owner_delete ON public.data_centre_estimate_drafts
  FOR DELETE TO authenticated
  USING ((SELECT data_centre_private.can_access()) AND owner_user_id = (SELECT auth.uid()));

CREATE INDEX data_centre_estimate_drafts_owner_updated_idx
  ON public.data_centre_estimate_drafts (owner_user_id, updated_at DESC, id);

CREATE FUNCTION data_centre_private.touch_estimate_draft()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
BEGIN
  NEW.revision := OLD.revision + 1;
  NEW.updated_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION data_centre_private.touch_estimate_draft() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER data_centre_estimate_drafts_touch
  BEFORE UPDATE ON public.data_centre_estimate_drafts
  FOR EACH ROW EXECUTE FUNCTION data_centre_private.touch_estimate_draft();
COMMENT ON TABLE public.data_centre_estimate_drafts IS 'Private user-owned repair estimate drafts; no accounting or history changes.';
