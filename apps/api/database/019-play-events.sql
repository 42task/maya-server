CREATE TABLE IF NOT EXISTS game_play_event (
  user_id bigint unsigned NOT NULL,
  event_day date NOT NULL,
  event varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  first_at datetime(3) NOT NULL,
  PRIMARY KEY (event_day, event, user_id),
  KEY ix_play_event_user (user_id, event_day),
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE,
  CHECK (event IN ('home_view','board_view','board_more','prize_rules','calendar_open','album_open','first_build','goal_set'))
) ENGINE=InnoDB;
