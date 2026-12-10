ALTER TABLE game_design_feedback
  ADD INDEX ix_feedback_achievement (user_id,status,deleted_at,parent_id,published_at),
  ALGORITHM=INPLACE, LOCK=NONE;
