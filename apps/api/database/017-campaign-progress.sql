CREATE TABLE IF NOT EXISTS game_campaign_progress (
  user_id bigint unsigned NOT NULL,
  game_id varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  revision bigint unsigned NOT NULL,
  snapshot json NOT NULL,
  last_mutation_id char(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  last_mutation_hash char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  updated_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id,game_id),
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
