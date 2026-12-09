CREATE TABLE IF NOT EXISTS game_campaign_leaderboard_participation (
  user_id bigint unsigned NOT NULL,
  game_id varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  joined_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id,game_id),
  KEY ix_campaign_leaderboard_by_game (game_id,user_id),
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
