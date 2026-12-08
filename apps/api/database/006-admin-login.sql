CREATE TABLE IF NOT EXISTS game_admin_guard (
  appid varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS game_admin_authority (
  appid varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  user_id bigint unsigned NOT NULL,
  active boolean NOT NULL DEFAULT TRUE,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at datetime(3) NULL,
  FOREIGN KEY (user_id) REFERENCES game_user(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS game_admin_authority_audit (
  id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  appid varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_id bigint unsigned NOT NULL,
  action varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_admin_authority_audit (appid,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS game_admin_login_challenge (
  id char(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  browser_hash char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  appid varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  origin varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  confirmation_code char(6) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status enum('pending','scanned','confirmed','cancelled','consumed','expired') NOT NULL DEFAULT 'pending',
  user_id bigint unsigned NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at datetime(3) NOT NULL,
  consumed_at datetime(3) NULL,
  qr_image mediumblob NULL,
  qr_content_type varchar(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  KEY ix_admin_challenge_expiry (expires_at),
  KEY ix_admin_challenge_app_expiry (appid,expires_at,id),
  FOREIGN KEY (user_id) REFERENCES game_user(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
