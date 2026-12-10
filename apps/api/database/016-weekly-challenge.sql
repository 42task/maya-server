CREATE TABLE IF NOT EXISTS game_weekly_challenge (
  user_id bigint unsigned NOT NULL PRIMARY KEY,
  week_start datetime(3) NOT NULL,
  kind enum('score','combo','boss') NOT NULL,
  goal int unsigned NOT NULL CHECK (goal BETWEEN 1 AND 99999),
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE
) ENGINE=InnoDB;
