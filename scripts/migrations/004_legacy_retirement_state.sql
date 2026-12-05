CREATE TABLE IF NOT EXISTS `dxsun_system_state` (
  `singleton_id` TINYINT UNSIGNED NOT NULL DEFAULT 1,
  `published_at` DATETIME(6) NULL,
  `legacy_cutoff_at` DATETIME(6) NULL,
  `legacy_retired_at` DATETIME(6) NULL,
  `updated_at` DATETIME(6) NOT NULL
    DEFAULT CURRENT_TIMESTAMP(6)
    ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`singleton_id`),
  CONSTRAINT `chk_dxsun_system_state_singleton`
    CHECK (`singleton_id` = 1),
  CONSTRAINT `chk_dxsun_system_state_publication`
    CHECK (
      (`published_at` IS NULL AND `legacy_cutoff_at` IS NULL)
      OR (
        `published_at` IS NOT NULL
        AND `legacy_cutoff_at` IS NOT NULL
        AND `legacy_cutoff_at` >= `published_at`
      )
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO `dxsun_system_state` (`singleton_id`)
VALUES (1)
ON DUPLICATE KEY UPDATE `singleton_id` = VALUES(`singleton_id`);
