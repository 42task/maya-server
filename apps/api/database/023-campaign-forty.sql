ALTER TABLE game_campaign_record
  DROP CHECK ck_campaign_record_stage,
  DROP CHECK ck_campaign_record_cleared,
  ADD CONSTRAINT ck_campaign_record_forty CHECK (
    max_stage_reached BETWEEN 1 AND 40 AND max_stage_reached=max_cleared+1
  )
