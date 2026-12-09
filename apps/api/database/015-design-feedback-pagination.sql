ALTER TABLE game_design_feedback ADD KEY ix_design_feedback_created_thread (parent_id,status,created_at,id);
