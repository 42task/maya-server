ALTER TABLE game_run
  MODIFY COLUMN attempted bigint unsigned NOT NULL DEFAULT 0,
  MODIFY COLUMN cleared bigint unsigned NOT NULL DEFAULT 0,
  MODIFY COLUMN max_combo bigint unsigned NOT NULL DEFAULT 0,
  MODIFY COLUMN perfects bigint unsigned NOT NULL DEFAULT 0;
