-- Read-only SQL, run by authorized archive operators. Keep this output local/private.
-- No contacts, VINs, addresses, files, service reports or financial data exported.
-- Export the JSON object (the value of vehicle_snapshot), not a paginated table.
SELECT jsonb_build_object(
  'schema_version', 1,
  'source', 'public.vehicles',
  'generated_at', to_char(statement_timestamp() AT TIME ZONE 'UTC',
                          'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'row_count', count(*),
  'vehicles', coalesce(jsonb_agg(jsonb_build_object(
    'registration', registration,
    'make', make,
    'model', model,
    'year', year
  ) ORDER BY registration), '[]'::jsonb)
) AS vehicle_snapshot
FROM public.vehicles;
