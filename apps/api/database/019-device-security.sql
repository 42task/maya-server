CREATE TABLE IF NOT EXISTS game_secure_device_ticket (
  ticket_hash char(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  user_id bigint unsigned NOT NULL,
  request_id char(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  expires_at datetime(3) NOT NULL,
  KEY ix_secure_device_ticket_expiry (expires_at),
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS game_secure_device_request (
  id char(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  claim_hash char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  confirmation_code char(6) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  ticket_hash char(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  user_id bigint unsigned NOT NULL,
  device_hash char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  upgrade_session_hash char(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  base_binding_id char(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  binding_id char(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  expires_at datetime(3) NOT NULL,
  confirmed_at datetime(3) NULL,
  KEY ix_secure_device_requests_owner (user_id, expires_at),
  KEY ix_secure_device_requests_expiry (expires_at),
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS game_device_signature (
  binding_id char(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  request_id char(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  FOREIGN KEY (binding_id) REFERENCES game_device_binding(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
