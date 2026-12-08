UPDATE game_referral r
JOIN game_user u ON u.id=r.invitee_id
SET r.qualified_at=UTC_TIMESTAMP(3)
WHERE r.qualified_at IS NULL
  AND u.phone IS NOT NULL
  AND u.phone_verified_at IS NOT NULL
  AND (
    EXISTS (SELECT 1 FROM game_rokid_binding b WHERE b.user_id=u.id)
    OR EXISTS (SELECT 1 FROM game_session s WHERE s.user_id=u.id AND s.kind='device')
  );
