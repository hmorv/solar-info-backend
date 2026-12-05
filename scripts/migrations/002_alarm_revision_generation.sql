ALTER TABLE `alarms`
  ADD COLUMN IF NOT EXISTS `revision` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS `generation_id` BINARY(16) NULL,
  ALGORITHM=INSTANT;

UPDATE `alarms`
SET
  `generation_id` = UNHEX(REPLACE(UUID(), '-', '')),
  `updated_at` = `updated_at`
WHERE `generation_id` IS NULL;

ALTER TABLE `alarms`
  MODIFY COLUMN `generation_id` BINARY(16) NOT NULL,
  ALGORITHM=INPLACE,
  LOCK=NONE;

CREATE UNIQUE INDEX IF NOT EXISTS `uq_alarms_generation_id`
  ON `alarms` (`generation_id`)
  ALGORITHM=INPLACE
  LOCK=NONE;
