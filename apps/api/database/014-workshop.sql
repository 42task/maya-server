CREATE TABLE IF NOT EXISTS game_workshop (
  user_id bigint unsigned NOT NULL PRIMARY KEY,
  builds varchar(9) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE
) ENGINE=InnoDB;
