CREATE TABLE IF NOT EXISTS game_user (
  id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  appid varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  openid varchar(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  nickname varchar(128) NOT NULL DEFAULT '玩家',
  phone varchar(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  phone_verified_at datetime(3) NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_wechat_identity (appid,openid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS game_session (
  token_hash char(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  kind enum('mini','device','admin') NOT NULL,
  user_id bigint unsigned NULL,
  agent_device_id varchar(255) NULL,
  expires_at datetime(3) NOT NULL,
  revoked_at datetime(3) NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_session_user (user_id,kind),
  KEY ix_session_expiry (expires_at),
  FOREIGN KEY (user_id) REFERENCES game_user(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS game_run (
  id char(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  user_id bigint unsigned NOT NULL,
  session_hash char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  game_id varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status enum('started','finished','void') NOT NULL DEFAULT 'started',
  score bigint unsigned NOT NULL DEFAULT 0,
  attempted int unsigned NOT NULL DEFAULT 0,
  cleared int unsigned NOT NULL DEFAULT 0,
  max_combo int unsigned NOT NULL DEFAULT 0,
  perfects int unsigned NOT NULL DEFAULT 0,
  duration_ms bigint unsigned NOT NULL DEFAULT 0,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at datetime(3) NULL,
  KEY ix_runs_user (user_id,game_id,status,score),
  KEY ix_runs_created (status,created_at),
  FOREIGN KEY (user_id) REFERENCES game_user(id),
  FOREIGN KEY (session_hash) REFERENCES game_session(token_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS game_best (
  game_id varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_id bigint unsigned NOT NULL,
  score bigint unsigned NOT NULL,
  PRIMARY KEY (game_id,user_id),
  KEY ix_best_rank (game_id,score DESC,user_id),
  FOREIGN KEY (user_id) REFERENCES game_user(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS game_admin_audit (
  id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  actor_session char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  action varchar(32) NOT NULL,
  target_id varchar(64) NOT NULL,
  reason varchar(256) NOT NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
