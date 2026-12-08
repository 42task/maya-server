CREATE TABLE IF NOT EXISTS game_device_binding (
  id char(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  device_hash char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_id bigint unsigned NOT NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_device_identifier (device_hash),
  UNIQUE KEY uq_device_owner (user_id),
  FOREIGN KEY (user_id) REFERENCES game_user(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
