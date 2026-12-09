ALTER TABLE game_design_feedback
  ADD COLUMN category varchar(16) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD KEY ix_design_feedback_category (parent_id,category,created_at,id);
