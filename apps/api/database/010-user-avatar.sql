ALTER TABLE game_user ADD COLUMN avatar_hash char(64) CHARACTER SET ascii COLLATE ascii_bin NULL;
ALTER TABLE game_user ADD COLUMN avatar_object_key varchar(255) CHARACTER SET ascii COLLATE ascii_bin NULL;
ALTER TABLE game_user ADD KEY ix_user_avatar_hash(avatar_hash);
CREATE TABLE IF NOT EXISTS game_avatar_upload_intent (
  id char(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  user_id bigint unsigned NOT NULL,
  object_key varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expected_size int unsigned NOT NULL,
  nickname varchar(128) NULL,
  status enum('pending','processing','complete') NOT NULL DEFAULT 'pending',
  expires_at datetime(3) NOT NULL,
  lease_token char(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  lease_until datetime(3) NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  completed_at datetime(3) NULL,
  KEY ix_avatar_intent_expiry (expires_at),
  KEY ix_avatar_intent_user_lease (user_id,status,lease_until),
  CONSTRAINT chk_avatar_upload_size CHECK (expected_size BETWEEN 1 AND 2097152),
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
