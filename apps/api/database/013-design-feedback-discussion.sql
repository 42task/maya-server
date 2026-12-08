ALTER TABLE game_design_feedback
  ADD COLUMN parent_id char(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD KEY ix_design_feedback_thread (parent_id,status,published_at,id),
  ADD CONSTRAINT fk_design_feedback_parent FOREIGN KEY (parent_id) REFERENCES game_design_feedback(id);

CREATE TABLE IF NOT EXISTS game_design_feedback_reaction (
  feedback_id char(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_id bigint unsigned NOT NULL,
  reaction enum('like','dislike') NOT NULL,
  PRIMARY KEY (feedback_id,user_id),
  KEY ix_design_feedback_reaction_count (feedback_id,reaction),
  FOREIGN KEY (feedback_id) REFERENCES game_design_feedback(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES game_user(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
