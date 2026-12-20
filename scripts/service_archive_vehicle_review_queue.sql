-- Private offline review export: only evidence needed to compare historical
-- vehicle labels against today's archive. Run as an authorized operator.
-- Never treat these results as corrections to approved labour/sales or fitment.
WITH source_rows AS (
  SELECT 'labour' AS dataset, id AS row_id, invoice_date AS document_date,
         registration, make, model, vehicle_year AS year FROM public.data_centre_labour
  UNION ALL SELECT 'part_sales',id,sale_date,registration,make,model,vehicle_year FROM public.data_centre_part_sales
  UNION ALL SELECT 'part_purchases',id,purchase_date,registration,make,model,vehicle_year FROM public.data_centre_part_purchases
  UNION ALL SELECT 'archive',NULL::uuid,NULL::date,registration,make,model,year FROM public.vehicles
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
         max(registration) AS registration, max(make) AS make, max(model) AS model, max(year) AS year
  FROM normalized WHERE dataset='archive' AND reg_key IS NOT NULL GROUP BY reg_key
), assessed AS (
  SELECT n.dataset, n.row_id, n.document_date, n.registration AS historical_registration,
    n.make AS historical_make, n.model AS historical_model, n.year AS historical_year,
    CASE WHEN a.records=1 THEN a.registration END AS archive_registration,
    CASE WHEN a.records=1 THEN a.make END AS archive_make,
    CASE WHEN a.records=1 THEN a.model END AS archive_model,
    CASE WHEN a.records=1 THEN a.year END AS archive_year,
    coalesce(a.records,0) AS archive_candidate_count,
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
SELECT dataset,row_id,document_date, historical_registration,historical_make,historical_model,historical_year,
       archive_registration,archive_make,archive_model,archive_year,archive_candidate_count,status,
       statement_timestamp() AS archive_checked_at,
       'review_only' AS disposition
FROM assessed
WHERE status <> 'registration_and_labels_agree'
ORDER BY dataset, status, document_date, row_id;
