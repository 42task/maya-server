CREATE TABLE IF NOT EXISTS game_telemetry_batch (
  appid varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  game_id varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  batch_id char(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  schema_version tinyint unsigned NOT NULL,
  payload json NOT NULL,
  payload_digest binary(32) NOT NULL,
  received_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (appid,game_id,batch_id),
  KEY ix_telemetry_period (appid,game_id,received_at)
) ENGINE=InnoDB
