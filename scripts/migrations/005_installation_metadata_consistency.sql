ALTER TABLE `push_devices`
  ADD COLUMN IF NOT EXISTS `metadata_revision` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS `last_intent_sequence` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS `push_token_status` VARCHAR(16) NOT NULL DEFAULT 'unknown';

ALTER TABLE `push_devices`
  ADD CONSTRAINT `chk_push_devices_token_status`
  CHECK (`push_token_status` IN ('unknown', 'none', 'present', 'invalidated'));

CREATE TABLE IF NOT EXISTS `push_device_invalid_tokens` (
  `installation_id` CHAR(36) NOT NULL,
  `slot` TINYINT UNSIGNED NOT NULL,
  `invalidated_token_verifier` BINARY(32) NOT NULL,
  `invalidated_token_key_version` SMALLINT UNSIGNED NOT NULL,
  PRIMARY KEY (`installation_id`, `slot`),
  KEY `idx_invalid_tokens_key_version` (`invalidated_token_key_version`),
  CONSTRAINT `fk_invalid_tokens_installation`
    FOREIGN KEY (`installation_id`) REFERENCES `push_devices` (`installation_id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `chk_invalid_tokens_slot` CHECK (`slot` BETWEEN 1 AND 8),
  CONSTRAINT `chk_invalid_tokens_key_version` CHECK (`invalidated_token_key_version` BETWEEN 1 AND 65535)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
