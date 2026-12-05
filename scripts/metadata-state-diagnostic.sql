SELECT
  auth_state,
  push_token_status,
  CASE WHEN push_token IS NULL THEN 'absent' ELSE 'present' END AS token_presence,
  COUNT(*) AS installation_count
FROM push_devices
GROUP BY auth_state, push_token_status, token_presence
ORDER BY auth_state, push_token_status, token_presence;
