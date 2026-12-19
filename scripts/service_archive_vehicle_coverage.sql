-- Read-only aggregate validation. This reports row counts, not customer data.
-- Same conservative plate-key rules as supplier_vehicle_match.py.
WITH source_rows AS (
  SELECT 'labour' AS dataset, registration, make, model, vehicle_year AS year FROM public.data_centre_labour
  UNION ALL SELECT 'part_sales',registration,make,model,vehicle_year FROM public.data_centre_part_sales
  UNION ALL SELECT 'part_purchases',registration,make,model,vehicle_year FROM public.data_centre_part_purchases
  UNION ALL SELECT 'archive',registration,make,model,year FROM public.vehicles
), keys AS (
  SELECT *,
    CASE WHEN trim(registration) ~ '^[A-Za-z0-9][A-Za-z0-9 -]*[A-Za-z0-9]$'
         AND length(registration) <= 80
         THEN upper(regexp_replace(trim(registration),'[ -]+','','g')) END AS raw_key,
    nullif(lower(regexp_replace(trim(make),'[[:space:]]+',' ','g')),'') AS make_key,
    nullif(lower(regexp_replace(trim(model),'[[:space:]]+',' ','g')),'') AS model_key
  FROM source_rows
), normalized AS (
  SELECT *, CASE WHEN raw_key ~ '^[A-Z0-9]{2,20}$'
       AND raw_key ~ '[A-Z]' AND raw_key ~ '[0-9]' THEN raw_key END AS reg_key
  FROM keys
), archive AS (
  SELECT reg_key,count(*) AS records, max(make_key) AS make_key, max(model_key) AS model_key,
         max(year) AS year
  FROM normalized WHERE dataset='archive' AND reg_key IS NOT NULL GROUP BY reg_key
), assessed AS (
  SELECT n.dataset,
    CASE WHEN n.reg_key IS NULL THEN 'invalid_or_absent_registration'
         WHEN a.records IS NULL THEN 'not_in_archive'
         WHEN a.records > 1 THEN 'ambiguous_archive_key'
         WHEN a.make_key IS NULL OR a.model_key IS NULL THEN 'incomplete_archive_labels'
         WHEN a.year IS NOT NULL AND a.year NOT BETWEEN 1900 AND 2100 THEN 'invalid_archive_year'
         WHEN (n.make_key IS NOT NULL AND n.make_key <> a.make_key)
           OR (n.model_key IS NOT NULL AND n.model_key <> a.model_key)
           OR (n.year IS NOT NULL AND (n.year NOT BETWEEN 1900 AND 2100 OR
               (a.year IS NOT NULL AND n.year <> a.year))) THEN 'vehicle_labels_conflict'
         WHEN n.year IS NOT NULL AND a.year IS NULL THEN 'archive_year_missing'
         WHEN n.make_key IS NULL OR n.model_key IS NULL THEN 'missing_source_labels'
         ELSE 'registration_and_labels_agree' END AS status
  FROM normalized n LEFT JOIN archive a ON a.reg_key=n.reg_key
  WHERE n.dataset <> 'archive'
)
SELECT jsonb_build_object(
  'archive_rows',(SELECT count(*) FROM source_rows WHERE dataset='archive'),
  'valid_archive_keys',(SELECT count(*) FROM archive),
  'duplicate_archive_keys',(SELECT count(*) FROM archive WHERE records>1),
  'unique_complete_archive_keys',(SELECT count(*) FROM archive WHERE records=1 AND make_key IS NOT NULL AND model_key IS NOT NULL),
  'service_visits',(SELECT count(*) FROM public.service_visits),
  'coverage',(SELECT jsonb_agg(row_to_json(c) ORDER BY dataset,status) FROM
               (SELECT dataset,status,count(*) AS rows FROM assessed GROUP BY dataset,status) c)
) AS matching_audit;
