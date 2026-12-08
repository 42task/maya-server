CREATE TABLE IF NOT EXISTS game_schema_migration (
  name varchar(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  applied_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE game_run ADD COLUMN legacy_score bigint unsigned NULL DEFAULT NULL;
ALTER TABLE game_run ADD COLUMN boss_cleared bigint unsigned NOT NULL DEFAULT 0;
ALTER TABLE game_run ADD COLUMN scoring_version tinyint unsigned NOT NULL DEFAULT 1;
ALTER TABLE game_run ALTER COLUMN scoring_version SET DEFAULT 2;

UPDATE game_run SET legacy_score=COALESCE(legacy_score,score),score=cleared,scoring_version=2
  WHERE game_id='leqi-manufacturing' AND scoring_version=1 AND status IN ('finished','void');

UPDATE game_run SET scoring_version=2
  WHERE game_id='leqi-manufacturing' AND scoring_version=1 AND status='started';

DELETE FROM game_best WHERE game_id='leqi-manufacturing';

INSERT INTO game_best(game_id,user_id,score)
  SELECT game_id,user_id,MAX(score) FROM game_run
  WHERE game_id='leqi-manufacturing' AND status='finished' GROUP BY game_id,user_id;

INSERT INTO game_schema_migration(name,applied_at) VALUES ('009-simple-scoring',UTC_TIMESTAMP(3));
