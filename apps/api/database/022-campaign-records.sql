CREATE TABLE IF NOT EXISTS game_campaign_record (
  user_id bigint unsigned NOT NULL,
  game_id varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  max_stage_reached tinyint unsigned NOT NULL,
  max_cleared tinyint unsigned NOT NULL,
  updated_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id,game_id),
  CONSTRAINT ck_campaign_record_stage CHECK (max_stage_reached BETWEEN 1 AND 20),
  CONSTRAINT ck_campaign_record_cleared CHECK (max_cleared <= 19 AND max_stage_reached=max_cleared+1),
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
