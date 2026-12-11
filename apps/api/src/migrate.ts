import 'dotenv/config';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { RowDataPacket } from 'mysql2/promise';
import { MysqlStore } from './store.ts';
export async function migrate(store: MysqlStore) {
  // Advisory locks belong to a MySQL connection. Keep that connection for every
  // schema read and DDL statement so concurrent startups cannot race an ALTER.
  const db = await store.pool.getConnection();
  let lockName = '', locked = false, failed = false;
  let migrationError: unknown;
  try {
    const [databases] = await db.query<RowDataPacket[]>('SELECT DATABASE() AS db');
    const database = databases[0]?.db;
    if (typeof database !== 'string' || !database) throw new Error('Schema migration requires a selected database');
    lockName = 'maya:migrate:' + createHash('sha256').update(database).digest('hex').slice(0, 48);
    const [lock] = await db.query<RowDataPacket[]>('SELECT GET_LOCK(?, 30) AS acquired', [lockName]);
    if (Number(lock[0]?.acquired) !== 1) throw new Error('Unable to acquire the schema migration lock');
    locked = true;
    // Initial schema and additive, idempotent migrations; no business data is deleted.
    const sql = await readFile(new URL('../database/001-init.sql', import.meta.url), 'utf8');
    for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) await db.query(statement);
    const [index] = await db.query<RowDataPacket[]>("SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='game_run' AND index_name='ix_runs_week' LIMIT 1");
    if (!index.length) await db.query(await readFile(new URL('../database/002-week-index.sql', import.meta.url), 'utf8'));
    const referrals = await readFile(new URL('../database/003-referrals.sql', import.meta.url), 'utf8');
    for (const statement of referrals.split(';').map(s => s.trim()).filter(Boolean)) await db.query(statement);
    await db.query(await readFile(new URL('../database/004-rokid-binding.sql', import.meta.url), 'utf8'));
    const [rokidSession] = await db.query<RowDataPacket[]>("SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='game_session' AND column_name='rokid_binding_id' LIMIT 1");
    if (!rokidSession.length) {
      await db.query(`ALTER TABLE game_session
        ADD COLUMN rokid_binding_id char(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
        ADD KEY ix_session_rokid_binding (rokid_binding_id),
        ADD CONSTRAINT fk_session_rokid_binding FOREIGN KEY (rokid_binding_id) REFERENCES game_rokid_binding(id) ON DELETE SET NULL`);
    }
    // Binding became the qualifying event. Existing proven bindings count too;
    // this additive, repeatable update preserves prior qualification timestamps.
    await db.query(await readFile(new URL('../database/005-invite-binding-qualification.sql', import.meta.url), 'utf8'));
    const adminLogin = await readFile(new URL('../database/006-admin-login.sql', import.meta.url), 'utf8');
    for (const statement of adminLogin.split(';').map(s => s.trim()).filter(Boolean)) await db.query(statement);
    await db.query(await readFile(new URL('../database/007-social-sharing.sql', import.meta.url), 'utf8'));
    const [narrowCounters] = await db.query<RowDataPacket[]>(`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name='game_run'
        AND column_name IN ('attempted','cleared','max_combo','perfects')
        AND (data_type<>'bigint' OR column_type NOT LIKE '%unsigned%') LIMIT 1`);
    if (narrowCounters.length) await db.query(await readFile(new URL('../database/008-endless-score-counters.sql', import.meta.url), 'utf8'));
    // Schema changes are individually checked because MySQL DDL commits itself.
    // Defaults mark pre-migration rows as v1 and every subsequent insert as v2.
    const [migrationTable, legacyColumn, bossColumn, versionColumn, versionDefault, ...simpleScoring] =
      (await readFile(new URL('../database/009-simple-scoring.sql', import.meta.url), 'utf8')).split(';').map(s => s.trim()).filter(Boolean);
    await db.query(migrationTable);
    const [scoreColumns] = await db.query<RowDataPacket[]>(`SELECT column_name AS column_name,column_default AS column_default FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name='game_run' AND column_name IN ('legacy_score','boss_cleared','scoring_version')`);
    if (!scoreColumns.some(column => column.column_name === 'legacy_score')) await db.query(legacyColumn);
    if (!scoreColumns.some(column => column.column_name === 'boss_cleared')) await db.query(bossColumn);
    const existingVersion = scoreColumns.find(column => column.column_name === 'scoring_version');
    if (!existingVersion) await db.query(versionColumn);
    if (String(existingVersion?.column_default) !== '2') await db.query(versionDefault);
    const [simpleScoringApplied] = await db.query<RowDataPacket[]>("SELECT 1 FROM game_schema_migration WHERE name='009-simple-scoring'");
    if (!simpleScoringApplied.length) {
      // Conversion, derived best scores and the completion marker commit on the
      // same locked connection. A crash retries all three without losing audit.
      await db.beginTransaction();
      try {
        for (const statement of simpleScoring) await db.query(statement);
        await db.commit();
      } catch (error) { await db.rollback(); throw error; }
    }
    const avatarStatements = (await readFile(new URL('../database/010-user-avatar.sql', import.meta.url), 'utf8')).split(';').map(value => value.trim()).filter(Boolean);
    const avatarChecks = [
      "SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='game_user' AND column_name='avatar_hash' LIMIT 1",
      "SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='game_user' AND column_name='avatar_object_key' LIMIT 1",
      "SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='game_user' AND index_name='ix_user_avatar_hash' LIMIT 1",
    ];
    if (avatarStatements.length !== avatarChecks.length + 1) throw new Error('Invalid avatar metadata migration');
    for (let index = 0; index < avatarChecks.length; index++) {
      const [existing] = await db.query<RowDataPacket[]>(avatarChecks[index]);
      if (!existing.length) await db.query(avatarStatements[index]);
    }
    await db.query(avatarStatements[avatarChecks.length]);
    await db.query(await readFile(new URL('../database/011-device-binding.sql', import.meta.url), 'utf8'));
    const [deviceSession] = await db.query<RowDataPacket[]>("SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='game_session' AND column_name='device_binding_id' LIMIT 1");
    if (!deviceSession.length) {
      await db.query(`ALTER TABLE game_session
        ADD COLUMN device_binding_id char(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
        ADD KEY ix_session_device_binding (device_binding_id),
        ADD CONSTRAINT fk_session_device_binding FOREIGN KEY (device_binding_id) REFERENCES game_device_binding(id) ON DELETE SET NULL`);
    }
    await db.query(await readFile(new URL('../database/012-design-feedback.sql', import.meta.url), 'utf8'));
    const [addThread, createReactions] = (await readFile(new URL('../database/013-design-feedback-discussion.sql', import.meta.url), 'utf8'))
      .split(';').map(statement => statement.trim()).filter(Boolean);
    const [feedbackParent] = await db.query<RowDataPacket[]>("SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='game_design_feedback' AND column_name='parent_id' LIMIT 1");
    if (!feedbackParent.length) await db.query(addThread);
    await db.query(createReactions);
    await db.query(await readFile(new URL('../database/014-workshop.sql', import.meta.url), 'utf8'));
    const [titleColumn] = await db.query<RowDataPacket[]>("SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='game_workshop' AND column_name='title_id' LIMIT 1");
    if (!titleColumn.length) await db.query('ALTER TABLE game_workshop ADD COLUMN title_id varchar(24) CHARACTER SET ascii COLLATE ascii_bin NULL');
    await db.query(await readFile(new URL('../database/015-achievements.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('../database/016-weekly-challenge.sql', import.meta.url), 'utf8'));
    const [roomColumn] = await db.query<RowDataPacket[]>("SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='game_workshop' AND column_name='room' LIMIT 1");
    if (!roomColumn.length) await db.query(await readFile(new URL('../database/017-workshop-room.sql', import.meta.url), 'utf8'));
    const [growthIndex] = await db.query<RowDataPacket[]>("SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='game_run' AND index_name='ix_runs_growth' LIMIT 1");
    if (!growthIndex.length) await db.query(await readFile(new URL('../database/018-growth-index.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('../database/019-play-events.sql', import.meta.url), 'utf8'));
    const [feedbackTitle] = await db.query<RowDataPacket[]>(
      "SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='game_design_feedback' AND column_name='title' LIMIT 1");
    if (!feedbackTitle.length) {
      await db.query(await readFile(new URL('../database/014-design-feedback-title.sql', import.meta.url), 'utf8'));
    }
    const [feedbackPaginationIndex] = await db.query<RowDataPacket[]>(
      "SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='game_design_feedback' AND index_name='ix_design_feedback_created_thread' LIMIT 1");
    if (!feedbackPaginationIndex.length) {
      await db.query(await readFile(new URL('../database/015-design-feedback-pagination.sql', import.meta.url), 'utf8'));
    }
    await db.query(await readFile(new URL('../database/016-announcements.sql', import.meta.url), 'utf8'));
    const [feedbackDeletion] = await db.query<RowDataPacket[]>(
      "SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='game_design_feedback' AND column_name='deleted_at' LIMIT 1");
    if (!feedbackDeletion.length) {
      await db.query(await readFile(new URL('../database/018-design-feedback-deletion.sql', import.meta.url), 'utf8'));
    }
    const [feedbackCategory] = await db.query<RowDataPacket[]>(
      "SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='game_design_feedback' AND column_name='category' LIMIT 1");
    if (!feedbackCategory.length) {
      await db.query(await readFile(new URL('../database/020-design-feedback-category.sql', import.meta.url), 'utf8'));
    }
    await db.query(await readFile(new URL('../database/021-minigame-records.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('../database/022-campaign-records.sql', import.meta.url), 'utf8'));
    const [expandedCampaign] = await db.query<RowDataPacket[]>(`SELECT 1 FROM information_schema.table_constraints
      WHERE constraint_schema=DATABASE() AND table_name='game_campaign_record'
        AND constraint_name='ck_campaign_record_forty' AND constraint_type='CHECK'`);
    if (!expandedCampaign.length) {
      await db.query(await readFile(new URL('../database/023-campaign-forty.sql', import.meta.url), 'utf8'));
    }
    await db.query(await readFile(new URL('../database/024-game-telemetry.sql', import.meta.url), 'utf8'));
    const [forumIndex] = await db.query<RowDataPacket[]>("SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='game_design_feedback' AND index_name='ix_feedback_achievement' LIMIT 1");
    if (!forumIndex.length) await db.query(await readFile(new URL('../database/021-forum-achievements.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('../database/017-campaign-progress.sql', import.meta.url), 'utf8'));
    const deviceSecurity = await readFile(new URL('../database/019-device-security.sql', import.meta.url), 'utf8');
    for (const statement of deviceSecurity.split(';').map(value => value.trim()).filter(Boolean)) await db.query(statement);
  } catch (error) {
    failed = true;
    migrationError = error;
    throw error;
  } finally {
    let reusable = true;
    try {
      if (locked) {
        const [released] = await db.query<RowDataPacket[]>('SELECT RELEASE_LOCK(?) AS released', [lockName]);
        if (Number(released[0]?.released) !== 1) throw new Error('Unable to release the schema migration lock');
      }
    } catch (error) {
      // Never return a connection that might still hold the advisory lock.
      reusable = false;
      db.destroy();
      if (failed) throw new AggregateError([migrationError, error], 'Schema migration and lock cleanup both failed');
      throw error;
    } finally {
      if (reusable) db.release();
    }
  }
}
if (import.meta.main) { const store = new MysqlStore(); try { await migrate(store); console.log('Database schema ready'); } finally { await store.pool.end(); } }
