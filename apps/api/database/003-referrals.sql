CREATE TABLE IF NOT EXISTS game_invite_code (
  user_id bigint unsigned NOT NULL PRIMARY KEY,
  code char(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_invite_code (code),
  FOREIGN KEY (user_id) REFERENCES game_user(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS game_referral (
  invitee_id bigint unsigned NOT NULL PRIMARY KEY,
  inviter_id bigint unsigned NOT NULL,
  created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  qualified_at datetime(3) NULL,
  KEY ix_referral_qualified (inviter_id,qualified_at),
  CONSTRAINT chk_referral_not_self CHECK (invitee_id<>inviter_id),
  FOREIGN KEY (invitee_id) REFERENCES game_user(id),
  FOREIGN KEY (inviter_id) REFERENCES game_user(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
