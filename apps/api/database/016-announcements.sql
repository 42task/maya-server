CREATE TABLE IF NOT EXISTS game_announcement (
  id char(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  appid varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  author_user_id bigint unsigned NOT NULL,
  submission_id varchar(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  title varchar(60) NOT NULL,
  content varchar(500) NOT NULL,
  status enum('pending','published','review','rejected','error') NOT NULL DEFAULT 'pending',
  attempt_id char(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  lease_expires_at datetime(3) NULL,
  published_at datetime(3) NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_announcement_submission (appid,submission_id),
  KEY ix_announcement_public (appid,status,published_at,id),
  KEY ix_announcement_admin (appid,created_at,id),
  FOREIGN KEY (author_user_id) REFERENCES game_user(id),
  CHECK ((status='published')=(published_at IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
