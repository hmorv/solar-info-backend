ALTER TABLE `push_devices`
  ADD CONSTRAINT `chk_push_devices_auth_state`
  CHECK (
    (
      `auth_state` = 'legacy'
      AND `credential_verifier` IS NULL
      AND `credential_key_version` IS NULL
      AND `authenticated_at` IS NULL
      AND `credential_rotated_at` IS NULL
      AND `revoked_at` IS NULL
      AND `pending_verifier` IS NULL
      AND `pending_key_version` IS NULL
      AND `pending_rotation_id` IS NULL
      AND `pending_expires_at` IS NULL
      AND `last_completed_rotation_id` IS NULL
    )
    OR
    (
      `auth_state` = 'authenticated'
      AND `credential_verifier` IS NOT NULL
      AND `credential_key_version` IS NOT NULL
      AND `authenticated_at` IS NOT NULL
      AND `revoked_at` IS NULL
      AND (
        (
          `pending_verifier` IS NULL
          AND `pending_key_version` IS NULL
          AND `pending_rotation_id` IS NULL
          AND `pending_expires_at` IS NULL
        )
        OR
        (
          `pending_verifier` IS NOT NULL
          AND `pending_key_version` IS NOT NULL
          AND `pending_rotation_id` IS NOT NULL
          AND `pending_expires_at` IS NOT NULL
        )
      )
    )
    OR
    (
      `auth_state` = 'revoked'
      AND `credential_verifier` IS NULL
      AND `credential_key_version` IS NULL
      AND `revoked_at` IS NOT NULL
      AND `pending_verifier` IS NULL
      AND `pending_key_version` IS NULL
      AND `pending_rotation_id` IS NULL
      AND `pending_expires_at` IS NULL
    )
  );
