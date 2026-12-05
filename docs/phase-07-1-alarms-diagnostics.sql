-- Phase 7.1 read-only operational diagnostics.
-- These aggregate queries deliberately omit installation IDs and push tokens.
-- Run against a read-only account on an authorized, non-production copy first.

-- Overall inventory and alarm counts.
SELECT
  (SELECT COUNT(*) FROM push_devices) AS total_installations,
  (SELECT COUNT(*) FROM push_devices WHERE push_token IS NOT NULL AND push_token <> '') AS installations_with_token,
  (SELECT COUNT(*) FROM push_devices WHERE push_token IS NULL OR push_token = '') AS installations_without_token,
  (SELECT COUNT(*) FROM push_devices WHERE notifications_enabled = 1) AS notifications_enabled_installations,
  (SELECT COUNT(DISTINCT installation_id) FROM alarms) AS installations_with_alarms,
  (SELECT COUNT(*) FROM alarms) AS total_alarms,
  (SELECT COUNT(*) FROM alarms WHERE enabled = 1) AS enabled_alarms,
  (SELECT COUNT(*) FROM alarms WHERE enabled = 0) AS disabled_alarms,
  (
    SELECT AVG(alarm_count)
    FROM (
      SELECT COUNT(a.id) AS alarm_count
      FROM push_devices p
      LEFT JOIN alarms a ON a.installation_id = p.installation_id
      GROUP BY p.installation_id
    ) AS per_installation
  ) AS average_alarms_per_installation,
  (
    SELECT MAX(alarm_count)
    FROM (
      SELECT COUNT(a.id) AS alarm_count
      FROM push_devices p
      LEFT JOIN alarms a ON a.installation_id = p.installation_id
      GROUP BY p.installation_id
    ) AS per_installation
  ) AS maximum_alarms_per_installation;

-- Distribution by number of alarms, including installations with zero alarms.
SELECT alarm_count, COUNT(*) AS installations
FROM (
  SELECT p.installation_id, COUNT(a.id) AS alarm_count
  FROM push_devices p
  LEFT JOIN alarms a ON a.installation_id = p.installation_id
  GROUP BY p.installation_id
) AS per_installation
GROUP BY alarm_count
ORDER BY alarm_count;

-- Aggregate count of installations above the original/default cap of 20.
SELECT COUNT(*) AS installations_over_20
FROM (
  SELECT p.installation_id
  FROM push_devices p
  JOIN alarms a ON a.installation_id = p.installation_id
  GROUP BY p.installation_id
  HAVING COUNT(a.id) > 20
) AS over_limit;

-- Candidate duplicate groups, counting disabled alarms as well.
-- Numeric conversion is intended for ordinary decimal legacy values. Scientific
-- notation and very high precision should be verified with alarmRules.js before
-- making any decision; this query is diagnostic and makes no data changes.
SELECT
  COUNT(DISTINCT installation_id) AS installations_with_duplicate_candidates,
  COUNT(*) AS duplicate_candidate_groups
FROM (
  SELECT
    installation_id,
    normalized_parameter,
    condition_type,
    numeric_condition_value
  FROM (
    SELECT
      installation_id,
      LOWER(REPLACE(REPLACE(REPLACE(parameter, '-', ''), '_', ''), ' ', '')) AS normalized_parameter,
      condition_type,
      CASE
        WHEN LOWER(REPLACE(REPLACE(REPLACE(parameter, '-', ''), '_', ''), ' ', '')) = 'xray'
          THEN CAST(SUBSTRING(threshold_value, 2) AS DECIMAL(30, 15)) *
            CASE UPPER(LEFT(threshold_value, 1))
              WHEN 'A' THEN 0.00000001
              WHEN 'B' THEN 0.0000001
              WHEN 'C' THEN 0.000001
              WHEN 'M' THEN 0.00001
              WHEN 'X' THEN 0.0001
            END
        ELSE CAST(threshold_value AS DECIMAL(30, 15))
      END AS numeric_condition_value
    FROM alarms
    WHERE condition_type IN ('greater', 'less')
      AND (
        (
          LOWER(REPLACE(REPLACE(REPLACE(parameter, '-', ''), '_', ''), ' ', '')) = 'xray'
          AND UPPER(threshold_value) REGEXP '^[ABCXM][0-9]+([.][0-9]+)?$'
        )
        OR
        (
          LOWER(REPLACE(REPLACE(REPLACE(parameter, '-', ''), '_', ''), ' ', '')) <> 'xray'
          AND threshold_value REGEXP '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)$'
        )
      )
  ) AS condition_keys
  GROUP BY installation_id, normalized_parameter, condition_type, numeric_condition_value
  HAVING COUNT(*) > 1
) AS duplicate_groups;

-- Activity recency; this is not a classification of abandoned installations.
SELECT
  SUM(last_seen_at < NOW() - INTERVAL 30 DAY) AS no_activity_30_days,
  SUM(last_seen_at < NOW() - INTERVAL 90 DAY) AS no_activity_90_days,
  SUM(last_seen_at < NOW() - INTERVAL 180 DAY) AS no_activity_180_days,
  SUM(last_seen_at < NOW() - INTERVAL 365 DAY) AS no_activity_365_days
FROM push_devices;

-- Installation age, grouped at the requested approximate intervals.
SELECT
  CASE
    WHEN created_at >= NOW() - INTERVAL 30 DAY THEN '0-30 days'
    WHEN created_at >= NOW() - INTERVAL 90 DAY THEN '31-90 days'
    WHEN created_at >= NOW() - INTERVAL 180 DAY THEN '91-180 days'
    WHEN created_at >= NOW() - INTERVAL 365 DAY THEN '181-365 days'
    ELSE 'over 365 days'
  END AS installation_age,
  COUNT(*) AS installations
FROM push_devices
GROUP BY installation_age
ORDER BY MIN(created_at) DESC;

-- Counts of potentially invalid historical thresholds by parameter.
-- These are flags for review, not instructions to rewrite or delete data.
SELECT
  normalized_parameter,
  SUM(is_potentially_invalid) AS potentially_invalid_alarms,
  COUNT(*) AS total_alarms_reviewed
FROM (
  SELECT
    LOWER(REPLACE(REPLACE(REPLACE(parameter, '-', ''), '_', ''), ' ', '')) AS normalized_parameter,
    CASE
      WHEN LOWER(REPLACE(REPLACE(REPLACE(parameter, '-', ''), '_', ''), ' ', '')) NOT IN (
        'solarflux', 'aindex', 'kindex', 'xray', 'sunspots', 'heliumline',
        'protonflux', 'electronflux', 'aurora', 'normalization', 'latdegree',
        'solarwind', 'magneticfield'
      ) THEN 1
      WHEN LOWER(REPLACE(REPLACE(REPLACE(parameter, '-', ''), '_', ''), ' ', '')) = 'xray'
        AND UPPER(threshold_value) NOT REGEXP '^[ABCXM][0-9]+([.][0-9]+)?$' THEN 1
      WHEN LOWER(REPLACE(REPLACE(REPLACE(parameter, '-', ''), '_', ''), ' ', '')) IN ('aindex', 'sunspots')
        AND (
          threshold_value NOT REGEXP '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$'
          OR CAST(threshold_value AS DOUBLE) < 0
          OR CAST(threshold_value AS DOUBLE) <> FLOOR(CAST(threshold_value AS DOUBLE))
        ) THEN 1
      WHEN LOWER(REPLACE(REPLACE(REPLACE(parameter, '-', ''), '_', ''), ' ', '')) = 'kindex'
        AND (
          threshold_value NOT REGEXP '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$'
          OR CAST(threshold_value AS DOUBLE) < 0
          OR CAST(threshold_value AS DOUBLE) > 9
          OR CAST(threshold_value AS DOUBLE) <> FLOOR(CAST(threshold_value AS DOUBLE))
        ) THEN 1
      WHEN LOWER(REPLACE(REPLACE(REPLACE(parameter, '-', ''), '_', ''), ' ', '')) IN (
        'solarflux', 'protonflux', 'electronflux', 'solarwind'
      )
        AND (
          threshold_value NOT REGEXP '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$'
          OR CAST(threshold_value AS DOUBLE) < 0
        ) THEN 1
      WHEN LOWER(REPLACE(REPLACE(REPLACE(parameter, '-', ''), '_', ''), ' ', '')) IN (
        'heliumline', 'aurora', 'normalization', 'latdegree', 'magneticfield'
      )
        AND threshold_value NOT REGEXP '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$' THEN 1
      ELSE 0
    END AS is_potentially_invalid
  FROM alarms
) AS validation_flags
GROUP BY normalized_parameter
ORDER BY normalized_parameter;
