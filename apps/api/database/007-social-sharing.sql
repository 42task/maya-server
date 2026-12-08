CREATE TABLE IF NOT EXISTS game_share_like (
  owner_id bigint unsigned NOT NULL,
  liker_id bigint unsigned NOT NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (owner_id,liker_id),
  KEY ix_share_like_week (created_at,owner_id),
  CONSTRAINT chk_share_like_not_self CHECK (owner_id<>liker_id),
  FOREIGN KEY (owner_id) REFERENCES game_user(id),
  FOREIGN KEY (liker_id) REFERENCES game_user(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
