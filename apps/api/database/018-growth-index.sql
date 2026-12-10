ALTER TABLE game_run
  ADD INDEX ix_runs_growth (user_id,game_id,status,finished_at,cleared,boss_cleared,perfects,max_combo,score),
  ALGORITHM=INPLACE, LOCK=NONE;
