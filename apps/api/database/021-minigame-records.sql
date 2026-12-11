CREATE TABLE IF NOT EXISTS game_minigame_record (
  user_id bigint unsigned NOT NULL,
  game_id varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  minigame_id varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  best_score int unsigned NOT NULL,
  unlocked_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id,game_id,minigame_id),
  CONSTRAINT ck_minigame_score CHECK (best_score <= 1000000),
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
