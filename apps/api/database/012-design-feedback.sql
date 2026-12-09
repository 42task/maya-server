CREATE TABLE IF NOT EXISTS game_design_feedback (
  id char(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  user_id bigint unsigned NOT NULL,
  submission_id varchar(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  nickname varchar(128) NOT NULL,
  content varchar(500) NOT NULL,
  status enum('pending','approved','review','rejected','error') NOT NULL DEFAULT 'pending',
  attempt_id char(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  lease_expires_at datetime(3) NULL,
  published_at datetime(3) NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_design_feedback_submission (user_id,submission_id),
  KEY ix_design_feedback_mine (user_id,created_at,id),
  KEY ix_design_feedback_feed (status,published_at,id),
  KEY ix_design_feedback_review (status,created_at,id),
  FOREIGN KEY (user_id) REFERENCES game_user(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
