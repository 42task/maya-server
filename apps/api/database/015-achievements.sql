CREATE TABLE IF NOT EXISTS game_achievement (
  user_id bigint unsigned NOT NULL,
  achievement_id varchar(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  unlocked_at datetime(3) NOT NULL,
  PRIMARY KEY (user_id, achievement_id),
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE
) ENGINE=InnoDB;
