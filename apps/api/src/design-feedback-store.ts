import { randomBytes } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { ApiError, AVATAR_ORIGIN, avatarPath, normalizePhone } from './domain.ts';
import type { MysqlStore } from './store.ts';
import { optionalCursor, TimeIdCursor } from './time-id-cursor.ts';

type FeedbackStatus = 'pending' | 'approved' | 'review' | 'rejected' | 'error';
type ReviewResult = Exclude<FeedbackStatus, 'pending'>;
type FeedbackReaction = 'like' | 'dislike' | null;
const feedbackCategories = ['discussion', 'gameplay', 'idea', 'bug', 'improvement', 'playtest', 'help'] as const;
export type FeedbackCategory = typeof feedbackCategories[number];
const defaultFeedbackCategory = 'discussion';
export type FeedbackSearch = { kind: 'text' | 'phone'; value: string };
export interface DesignFeedbackItem {
  id: string;
  title: string | null;
  category: FeedbackCategory | null;
  content: string;
  createdAt: string;
  status: FeedbackStatus;
  parentId: string | null;
}
export interface FeedbackAttempt {
  item: DesignFeedbackItem;
  nickname: string;
  openid: string;
  attemptId: string;
}

const retryableSql = `(f.status='error' OR (f.status='pending' AND f.lease_expires_at<=UTC_TIMESTAMP(3)))`;
const categoryFilterSql = `AND (f.category=? OR (f.category IS NULL AND ?='discussion'))`;
const itemColumns = 'f.id,f.nickname,f.title,f.category,f.content,f.created_at,f.status,f.parent_id';
const authorColumns = itemColumns + ',f.user_id,u.avatar_hash';
const visibleColumns = itemColumns + ',f.user_id,f.avatar_hash';
const reactionColumns = `(SELECT COUNT(*) FROM game_design_feedback_reaction r WHERE r.feedback_id=f.id AND r.reaction='like') AS likes,
  (SELECT COUNT(*) FROM game_design_feedback_reaction r WHERE r.feedback_id=f.id AND r.reaction='dislike') AS dislikes,
  (SELECT r.reaction FROM game_design_feedback_reaction r WHERE r.feedback_id=f.id AND r.user_id=?) AS my_reaction`;
const boardPageSize = 40;
const replyPageSize = 10;
const positionColumns = { time: 'f.created_at', id: 'f.id' };
const createdAt = (item: { createdAt: string }) => item.createdAt;
const newId = () => randomBytes(16).toString('hex');
const notFound = () => new ApiError(404, 'DESIGN_FEEDBACK_NOT_FOUND', '留言不存在');
const invalidCursor = () => new ApiError(422, 'INVALID_DESIGN_FEEDBACK_CURSOR', '分页位置已失效，请刷新后重试');
const invalidCategory = () => new ApiError(422, 'INVALID_DESIGN_FEEDBACK_CATEGORY', '请选择有效的帖子分类');
const stateConflict = () => new ApiError(409, 'DESIGN_FEEDBACK_STATE_CONFLICT', '留言的审核状态已变化，请刷新后重试');

function feedbackLine(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const line = value.trim();
  return line && [...line].length <= 60 && !/[\p{Cc}\p{Cs}]/u.test(line) ? line : null;
}

export function optionalFeedbackCategory(value: unknown): FeedbackCategory | undefined {
  if (value === undefined) return undefined;
  const category = feedbackCategories.find(category => category === value);
  if (category === undefined) throw invalidCategory();
  return category;
}

export function feedbackBody(body: Record<string, unknown>) {
  const content = typeof body.content === 'string' ? body.content.trim().replace(/\r\n?/g, '\n') : '';
  const length = [...content].length;
  if (length < 3 || length > 500 || /[\p{Cc}\p{Cs}]/u.test(content.replace(/[\n\t]/g, ''))) {
    throw new ApiError(422, 'INVALID_DESIGN_FEEDBACK', '留言须为 3–500 个有效字符');
  }
  const submissionId = body.submissionId;
  if (typeof submissionId !== 'string' || !/^[A-Za-z0-9_-]{16,80}$/.test(submissionId)) {
    throw new ApiError(422, 'INVALID_SUBMISSION_ID', '留言提交编号无效');
  }
  const parentId = body.parentId === undefined ? null : body.parentId;
  if (parentId !== null && (typeof parentId !== 'string' || !/^[a-f0-9]{32}$/.test(parentId))) {
    throw new ApiError(422, 'INVALID_DESIGN_FEEDBACK_PARENT', '回复目标无效');
  }
  if (parentId !== null) {
    if (body.title != null) throw new ApiError(422, 'INVALID_DESIGN_FEEDBACK_TITLE', '回复只需填写正文');
    if (body.category != null) throw invalidCategory();
    return { content, submissionId, parentId, title: null, category: null };
  }
  const title = feedbackLine(body.title);
  if (title === null) throw new ApiError(422, 'INVALID_DESIGN_FEEDBACK_TITLE', '标题须为 1–60 个有效字符');
  const category = optionalFeedbackCategory(body.category) ?? defaultFeedbackCategory;
  return { content, submissionId, parentId, title, category };
}

export function feedbackSearch(body: Record<string, unknown>): FeedbackSearch {
  const query = feedbackLine(body.query);
  if (query === null) throw new ApiError(422, 'INVALID_DESIGN_FEEDBACK_SEARCH', '搜索关键词须为 1–60 个有效字符');
  const phone = normalizePhone(query.normalize('NFKC'));
  if (phone !== null) return { kind: 'phone', value: phone };
  return { kind: 'text', value: query };
}

export function feedbackCursor(value: unknown): string | null {
  return optionalCursor(value, invalidCursor);
}

export function feedbackThreadId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw notFound();
  return value;
}

export function feedbackReaction(body: Record<string, unknown>): FeedbackReaction {
  const reaction = body.reaction;
  if (reaction === 'like' || reaction === 'dislike' || reaction === null) return reaction;
  throw new ApiError(422, 'INVALID_DESIGN_FEEDBACK_REACTION', '请选择赞、踩或取消评价');
}

function ownItem(row: RowDataPacket): DesignFeedbackItem {
  return {
    id: row.id, title: row.title, content: row.content, status: row.status, parentId: row.parent_id,
    category: row.parent_id === null ? topLevelCategory(row) : null,
    createdAt: new Date(typeof row.created_at === 'string' ? row.created_at.replace(' ', 'T') + 'Z' : row.created_at).toISOString(),
  };
}

function topLevelCategory(row: RowDataPacket): FeedbackCategory {
  return row.category ?? defaultFeedbackCategory;
}

export function withReplyDeletionPermission(item: DesignFeedbackItem) {
  return item.parentId === null ? item : { ...item, canDelete: true as const };
}

function reactionView(row: RowDataPacket) {
  return { id: row.id as string, likes: Number(row.likes), dislikes: Number(row.dislikes), myReaction: row.my_reaction as FeedbackReaction };
}

function publicItem(row: RowDataPacket) {
  const { content, createdAt } = ownItem(row);
  const avatar = avatarPath(row.avatar_hash, String(row.user_id));
  return { ...reactionView(row), nickname: row.nickname as string, avatarUrl: avatar ? AVATAR_ORIGIN + avatar : null, content, createdAt };
}

function publicReply(row: RowDataPacket, userId: string | null) {
  return { ...publicItem(row), canDelete: userId !== null && String(row.user_id) === userId };
}

export class DesignFeedbackStore {
  private readonly store: MysqlStore;
  private readonly cursors: TimeIdCursor;

  constructor(store: MysqlStore, cursorSecret: string | Buffer = randomBytes(32)) {
    this.store = store;
    this.cursors = new TimeIdCursor(cursorSecret, 'maya/design-feedback/cursor/v1', invalidCursor);
  }

  private async player(db: Pool | PoolConnection, appId: string, userId: string, lock = false) {
    const [owner] = await this.store.rows('SELECT openid,nickname FROM game_user WHERE id=? AND appid=?' + (lock ? ' FOR UPDATE' : ''), [userId, appId], db);
    if (!owner?.openid) throw new ApiError(401, 'LOGIN_REQUIRED', '账号不存在，请重新登录');
    return owner;
  }

  private async isBound(db: Pool | PoolConnection, userId: string) {
    const [row] = await this.store.rows(`SELECT EXISTS (SELECT 1 FROM game_device_binding WHERE user_id=?)
      OR EXISTS (SELECT 1 FROM game_rokid_binding WHERE user_id=?) AS bound`, [userId, userId], db);
    return Boolean(Number(row.bound));
  }

  async list(appId: string, userId: string | null, search?: FeedbackSearch, cursor: string | null = null, category?: FeedbackCategory) {
    if (userId !== null) await this.player(this.store.pool, appId, userId);
    const scope = search ? [appId, 'search', search.kind, search.value] : [appId, 'board'];
    if (category !== undefined) scope.push('category', category);
    const boundary = this.cursors.condition(cursor, scope, positionColumns);
    const categoryFilter = category === undefined ? '' : categoryFilterSql;
    const categoryValues = category === undefined ? [] : [category, category];
    let searchFilter = '';
    const searchValues: string[] = [];
    if (search?.kind === 'phone') {
      searchFilter = 'AND u.phone_verified_at IS NOT NULL AND u.phone=?';
      searchValues.push(search.value);
    } else if (search?.kind === 'text') {
      searchFilter = `AND (
        LOCATE(?,COALESCE(f.title,LEFT(TRIM(SUBSTRING_INDEX(f.content,CHAR(10),1)),60)))>0
        OR LOCATE(?,f.nickname)>0)`;
      searchValues.push(search.value, search.value);
    }
    const [visible, mine, canPost] = await Promise.all([
      this.store.rows(`WITH heads AS (
        SELECT ${authorColumns} FROM game_design_feedback f JOIN game_user u ON u.id=f.user_id
        WHERE u.appid=? AND f.parent_id IS NULL AND f.status='approved' AND f.deleted_at IS NULL
          ${searchFilter} ${categoryFilter} ${boundary.sql}
        ORDER BY f.created_at DESC,f.id DESC LIMIT ${boardPageSize + 1}
      ), visible AS (
        SELECT * FROM heads
        UNION ALL
        SELECT preview.* FROM heads h JOIN LATERAL (
          SELECT ${authorColumns} FROM game_design_feedback f JOIN game_user u ON u.id=f.user_id
          WHERE u.appid=? AND f.parent_id=h.id AND f.status='approved' AND f.deleted_at IS NULL
          ORDER BY f.created_at DESC,f.id DESC LIMIT ${replyPageSize + 1}
        ) preview ON TRUE
      )
      SELECT ${visibleColumns},${reactionColumns},
        CASE WHEN f.parent_id IS NULL THEN (
          SELECT COUNT(*) FROM game_design_feedback r JOIN game_user a ON a.id=r.user_id
          WHERE r.parent_id=f.id AND r.status='approved' AND r.deleted_at IS NULL AND a.appid=?
        ) END AS reply_count
      FROM visible f ORDER BY f.created_at DESC,f.id DESC`,
      [appId, ...searchValues, ...categoryValues, ...boundary.values, appId, userId, appId]),
      userId === null ? [] : this.store.rows(`SELECT ${itemColumns} FROM game_design_feedback f
        WHERE f.user_id=? AND f.deleted_at IS NULL ORDER BY f.created_at DESC,f.id DESC LIMIT 20`, [userId]),
      userId === null ? false : this.isBound(this.store.pool, userId),
    ]);
    const heads = [], replies = new Map<string, ReturnType<typeof publicReply>[]>();
    for (const row of visible) {
      if (row.parent_id === null) {
        heads.push({ ...publicItem(row), title: row.title as string | null, category: topLevelCategory(row), replyCount: Number(row.reply_count) });
      } else {
        const thread = replies.get(row.parent_id) ?? [];
        thread.push(publicReply(row, userId));
        replies.set(row.parent_id, thread);
      }
    }
    const page = this.cursors.page(heads, boardPageSize, scope, createdAt);
    const items = page.items.map(item => {
      const preview = this.cursors.page(replies.get(item.id) ?? [], replyPageSize, [appId, 'replies', item.id], createdAt);
      return { ...item, replies: preview.items, nextReplyCursor: preview.nextCursor };
    });
    return { items, mine: mine.map(row => withReplyDeletionPermission(ownItem(row))), canPost, nextCursor: page.nextCursor };
  }

  async replies(appId: string, userId: string | null, parentId: string, cursor: string | null = null) {
    if (userId !== null) await this.player(this.store.pool, appId, userId);
    const scope = [appId, 'replies', parentId];
    const boundary = this.cursors.condition(cursor, scope, positionColumns);
    const rows = await this.store.rows(`WITH parent AS (
      SELECT p.id FROM game_design_feedback p JOIN game_user a ON a.id=p.user_id
      WHERE p.id=? AND a.appid=? AND p.parent_id IS NULL AND p.status='approved' AND p.deleted_at IS NULL
    )
    SELECT ${visibleColumns},${reactionColumns} FROM parent p
    LEFT JOIN LATERAL (
      SELECT ${authorColumns} FROM game_design_feedback f JOIN game_user u ON u.id=f.user_id
      WHERE u.appid=? AND f.parent_id=p.id AND f.status='approved' AND f.deleted_at IS NULL ${boundary.sql}
      ORDER BY f.created_at DESC,f.id DESC LIMIT ${replyPageSize + 1}
    ) f ON TRUE
    ORDER BY f.created_at DESC,f.id DESC`, [parentId, appId, userId, appId, ...boundary.values]);
    if (rows.length === 0) throw notFound();
    // The visible parent still produces one null-extended row when no replies match.
    return this.cursors.page(rows[0].id === null ? [] : rows.map(row => publicReply(row, userId)), replyPageSize, scope, createdAt);
  }

  async start(appId: string, userId: string, content: string, submissionId: string,
    parentId: string | null = null, title: string | null = null,
    category: FeedbackCategory | null = parentId === null ? defaultFeedbackCategory : null) {
    return this.store.transaction(async db => {
      // Device and legacy binding changes use the same owner lock. Submission
      // eligibility, deduplication and durable intake therefore commit together.
      const owner = await this.player(db, appId, userId, true);
      if (!await this.isBound(db, userId)) throw new ApiError(403, 'DESIGN_FEEDBACK_BINDING_REQUIRED', '绑定眼镜后即可参与游戏设计');
      const [existing] = await this.store.rows(`SELECT ${itemColumns},f.deleted_at FROM game_design_feedback f
        WHERE user_id=? AND submission_id=?`, [userId, submissionId], db);
      if (existing) {
        if (existing.deleted_at !== null) throw notFound();
        const item = ownItem(existing);
        if (title !== item.title || content !== item.content || parentId !== item.parentId || category !== item.category) {
          throw new ApiError(409, 'DESIGN_FEEDBACK_SUBMISSION_CONFLICT', '提交编号已用于另一条留言');
        }
        return { item, attempt: null };
      }
      if (parentId !== null) {
        const [parent] = await this.store.rows(`SELECT f.id FROM game_design_feedback f JOIN game_user u ON u.id=f.user_id
          WHERE f.id=? AND u.appid=? AND f.status='approved' AND f.parent_id IS NULL AND f.deleted_at IS NULL
          FOR SHARE OF f`, [parentId, appId], db);
        if (!parent) throw new ApiError(404, 'DESIGN_FEEDBACK_PARENT_NOT_FOUND', '可回复的留言不存在');
      }
      const id = newId(), attemptId = newId();
      await db.execute(`INSERT INTO game_design_feedback
        (id,user_id,submission_id,nickname,title,category,content,parent_id,attempt_id,lease_expires_at,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3)+INTERVAL 90 SECOND,UTC_TIMESTAMP(3))`,
      [id, userId, submissionId, owner.nickname, title, category, content, parentId, attemptId]);
      const item = await this.item(db, id);
      return { item, attempt: { item, nickname: owner.nickname, openid: owner.openid, attemptId } as FeedbackAttempt };
    });
  }

  async finish(attempt: FeedbackAttempt, status: ReviewResult) {
    return this.store.transaction(async db => {
      // An older attempt cannot publish after the lease is reclaimed.
      await db.execute(`UPDATE game_design_feedback SET status=?,attempt_id=NULL,lease_expires_at=NULL,
        published_at=IF(?='approved',UTC_TIMESTAMP(3),NULL)
        WHERE id=? AND deleted_at IS NULL AND status='pending' AND attempt_id=? AND lease_expires_at>UTC_TIMESTAMP(3)`,
      [status, status, attempt.item.id, attempt.attemptId]);
      return this.item(db, attempt.item.id);
    });
  }

  async remove(appId: string, userId: string, id: string) {
    return this.store.transaction(async db => {
      await this.player(db, appId, userId);
      const [target] = await this.store.rows(`SELECT deleted_at,parent_id FROM game_design_feedback
        WHERE id=? AND user_id=? FOR UPDATE`, [id, userId], db);
      if (!target) throw notFound();
      if (target.deleted_at !== null) return { ok: true as const };
      if (target.parent_id !== null) {
        await db.execute(`UPDATE game_design_feedback
          SET deleted_at=UTC_TIMESTAMP(3),attempt_id=NULL,lease_expires_at=NULL
          WHERE id=?`, [id]);
      } else {
        // Reply insertion holds a shared lock on this parent until its transaction commits.
        await db.execute(`UPDATE game_design_feedback f
          SET f.deleted_at=UTC_TIMESTAMP(3),f.attempt_id=NULL,f.lease_expires_at=NULL
          WHERE f.deleted_at IS NULL AND (f.id=? OR f.parent_id=?)
            AND EXISTS (SELECT 1 FROM game_user u WHERE u.id=f.user_id AND u.appid=?)`, [id, id, appId]);
      }
      return { ok: true as const };
    });
  }

  async react(appId: string, userId: string, id: string, reaction: FeedbackReaction) {
    return this.store.transaction(async db => {
      await this.player(db, appId, userId);
      // Serialize responses for the same post so returned counts include the
      // committed choices from parallel voters as well as this transaction.
      const [target] = await this.store.rows(`SELECT f.id FROM game_design_feedback f JOIN game_user u ON u.id=f.user_id
        WHERE f.id=? AND u.appid=? AND f.status='approved' AND f.deleted_at IS NULL
          AND (f.parent_id IS NULL OR EXISTS (
            SELECT 1 FROM game_design_feedback p JOIN game_user a ON a.id=p.user_id
            WHERE p.id=f.parent_id AND a.appid=u.appid AND p.parent_id IS NULL AND p.status='approved' AND p.deleted_at IS NULL
          )) FOR UPDATE OF f`, [id, appId], db);
      if (!target) throw notFound();
      if (reaction === null) {
        await db.execute('DELETE FROM game_design_feedback_reaction WHERE feedback_id=? AND user_id=?', [id, userId]);
      } else {
        await db.execute(`INSERT INTO game_design_feedback_reaction (feedback_id,user_id,reaction) VALUES (?,?,?)
          ON DUPLICATE KEY UPDATE reaction=?`, [id, userId, reaction, reaction]);
      }
      const [row] = await this.store.rows(`SELECT f.id,${reactionColumns} FROM game_design_feedback f WHERE f.id=?`, [userId, id], db);
      return reactionView(row);
    });
  }

  async queue(appId: string, limit: number, category?: FeedbackCategory) {
    const filter = category === undefined
      ? `AND f.status IN ('pending','review','error') AND (f.parent_id IS NULL OR p.id IS NOT NULL)`
      : `AND f.parent_id IS NULL ${categoryFilterSql}`;
    const order = category === undefined
      ? `CASE WHEN f.status='review' THEN 0 WHEN ${retryableSql} THEN 1 ELSE 2 END, f.created_at ASC,f.id ASC`
      : 'f.created_at DESC,f.id DESC';
    const values = category === undefined ? [appId, limit] : [appId, category, category, limit];
    const rows = await this.store.rows(`SELECT ${itemColumns},${retryableSql} AS retryable,
      p.title AS parent_title,p.content AS parent_content
      FROM game_design_feedback f JOIN game_user u ON u.id=f.user_id
      LEFT JOIN game_design_feedback p ON p.id=f.parent_id AND p.deleted_at IS NULL
      WHERE u.appid=? AND f.deleted_at IS NULL ${filter}
      ORDER BY ${order} LIMIT ?`, values);
    return rows.map(row => ({ ...ownItem(row), nickname: row.nickname as string, retryable: Boolean(Number(row.retryable)),
      parentTitle: row.parent_title as string | null, parentContent: row.parent_content as string | null }));
  }

  async retry(appId: string, id: string, adminSession: string): Promise<FeedbackAttempt> {
    return this.store.transaction(async db => {
      const row = await this.lockedForAdmin(db, appId, id);
      if (!Number(row.retryable)) throw stateConflict();
      const attemptId = newId();
      await db.execute(`UPDATE game_design_feedback SET status='pending',attempt_id=?,
        lease_expires_at=UTC_TIMESTAMP(3)+INTERVAL 90 SECOND WHERE id=?`, [attemptId, id]);
      await this.audit(db, adminSession, id, 'retry');
      return { item: await this.item(db, id), nickname: row.nickname, openid: row.openid, attemptId };
    });
  }

  async decide(appId: string, id: string, action: 'approve' | 'reject', adminSession: string) {
    return this.store.transaction(async db => {
      const row = await this.lockedForAdmin(db, appId, id);
      if (row.status !== 'review') throw stateConflict();
      const status = action === 'approve' ? 'approved' : 'rejected';
      const [result] = await db.execute<ResultSetHeader>(`UPDATE game_design_feedback SET status=?,
        published_at=IF(?='approved',UTC_TIMESTAMP(3),NULL) WHERE id=? AND status='review'`, [status, status, id]);
      if (result.affectedRows !== 1) throw stateConflict();
      await this.audit(db, adminSession, id, action);
      return this.item(db, id);
    });
  }

  private async item(db: PoolConnection, id: string) {
    const [row] = await this.store.rows(`SELECT ${itemColumns} FROM game_design_feedback f WHERE f.id=? AND f.deleted_at IS NULL`, [id], db);
    if (!row) throw notFound();
    return ownItem(row);
  }

  private async lockedForAdmin(db: PoolConnection, appId: string, id: string) {
    const [row] = await this.store.rows(`SELECT ${itemColumns},u.openid,${retryableSql} AS retryable
      FROM game_design_feedback f JOIN game_user u ON u.id=f.user_id WHERE f.id=? AND u.appid=? AND f.deleted_at IS NULL FOR UPDATE OF f`, [id, appId], db);
    if (!row) throw notFound();
    return row;
  }

  private async audit(db: PoolConnection, adminSession: string, id: string, action: 'approve' | 'reject' | 'retry') {
    await db.execute('INSERT INTO game_admin_audit(actor_session,action,target_id,reason) VALUES (?,?,?,?)',
      [adminSession, 'design_feedback_' + action, id, '']);
  }
}
