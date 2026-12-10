import { randomBytes } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { AdminLoginStore } from './admin-login-store.ts';
import { ApiError } from './domain.ts';
import type { MysqlStore } from './store.ts';
import { optionalCursor, TimeIdCursor } from './time-id-cursor.ts';

type AnnouncementStatus = 'pending' | 'published' | 'review' | 'rejected' | 'error';
type ReviewStatus = Exclude<AnnouncementStatus, 'pending'>;

export interface PublicAnnouncement {
  id: string;
  title: string;
  content: string;
  publishedAt: string;
}

export interface AdminAnnouncement extends Omit<PublicAnnouncement, 'publishedAt'> {
  createdAt: string;
  publishedAt: string | null;
  status: AnnouncementStatus;
  retryable: boolean;
}

export interface AnnouncementAttempt {
  item: AdminAnnouncement;
  openid: string;
  attemptId: string;
}

const pageSize = 20;
const publicColumns = 'id,title,content,published_at';
const retryableSql = "(status='error' OR (status='pending' AND lease_expires_at<=UTC_TIMESTAMP(3)))";
const adminColumns = publicColumns + ',created_at,status,' + retryableSql + ' AS retryable';
const newId = () => randomBytes(16).toString('hex');
const notFound = () => new ApiError(404, 'ANNOUNCEMENT_NOT_FOUND', '通告不存在');
const invalidCursor = () => new ApiError(422, 'INVALID_ANNOUNCEMENT_CURSOR', '分页位置已失效，请刷新后重试');

export function announcementCursor(value: unknown): string | null {
  return optionalCursor(value, invalidCursor);
}

export function announcementId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw notFound();
  return value;
}

export function announcementBody(body: Record<string, unknown>) {
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title || [...title].length > 60 || /[\p{Cc}\p{Cs}]/u.test(title)) {
    throw new ApiError(422, 'INVALID_ANNOUNCEMENT_TITLE', '标题须为 1–60 个有效字符');
  }
  const content = typeof body.content === 'string' ? body.content.trim().replace(/\r\n?/g, '\n') : '';
  if (!content || [...content].length > 500 || /[\p{Cc}\p{Cs}]/u.test(content.replace(/[\n\t]/g, ''))) {
    throw new ApiError(422, 'INVALID_ANNOUNCEMENT_CONTENT', '正文须为 1–500 个有效字符');
  }
  const submissionId = body.submissionId;
  if (typeof submissionId !== 'string' || !/^[A-Za-z0-9_-]{16,80}$/.test(submissionId)) {
    throw new ApiError(422, 'INVALID_SUBMISSION_ID', '通告提交编号无效');
  }
  return { title, content, submissionId };
}

function utc(value: string | Date) {
  return value instanceof Date ? value.toISOString() : new Date(value.replace(' ', 'T') + 'Z').toISOString();
}

function publicItem(row: RowDataPacket): PublicAnnouncement {
  return { id: row.id, title: row.title, content: row.content, publishedAt: utc(row.published_at) };
}

function adminItem(row: RowDataPacket): AdminAnnouncement {
  return {
    id: row.id, title: row.title, content: row.content, createdAt: utc(row.created_at),
    publishedAt: row.published_at === null ? null : utc(row.published_at),
    status: row.status, retryable: Boolean(Number(row.retryable)),
  };
}

export class AnnouncementStore {
  private readonly store: MysqlStore;
  private readonly admins: AdminLoginStore;
  private readonly cursors: TimeIdCursor;

  constructor(store: MysqlStore, admins: AdminLoginStore, cursorSecret: string | Buffer = randomBytes(32)) {
    this.store = store;
    this.admins = admins;
    this.cursors = new TimeIdCursor(cursorSecret, 'maya/announcement/cursor/v1', invalidCursor);
  }

  private async rowsForPage(appId: string, cursor: string | null, view: 'public' | 'admin') {
    const scope = [appId, view];
    const publicView = view === 'public';
    const columns = publicView ? publicColumns : adminColumns;
    const time = publicView ? 'published_at' : 'created_at';
    const visible = publicView ? "AND status='published'" : '';
    const boundary = this.cursors.condition(cursor, scope, { time, id: 'id' });
    const rows = await this.store.rows(`SELECT ${columns} FROM game_announcement
      WHERE appid=? ${visible} ${boundary.sql}
      ORDER BY ${time} DESC,id DESC LIMIT ${pageSize + 1}`, [appId, ...boundary.values]);
    return { rows, scope };
  }

  async list(appId: string, cursor: string | null = null) {
    const { rows, scope } = await this.rowsForPage(appId, cursor, 'public');
    return this.cursors.page(rows.map(publicItem), pageSize, scope, item => item.publishedAt);
  }

  async listAdmin(appId: string, cursor: string | null = null) {
    const { rows, scope } = await this.rowsForPage(appId, cursor, 'admin');
    return this.cursors.page(rows.map(adminItem), pageSize, scope, item => item.createdAt);
  }

  async start(appId: string, userId: string, title: string, content: string, submissionId: string) {
    return this.store.transaction(async db => {
      const openid = await this.admins.lockRootOpenId(appId, userId, db);
      const [existing] = await this.store.rows(
        `SELECT ${adminColumns} FROM game_announcement WHERE appid=? AND submission_id=?`, [appId, submissionId], db);
      if (existing) {
        if (title !== existing.title || content !== existing.content) {
          throw new ApiError(409, 'ANNOUNCEMENT_SUBMISSION_CONFLICT', '提交编号已用于另一条通告');
        }
        return { item: adminItem(existing), attempt: null };
      }
      const id = newId(), attemptId = newId();
      await db.execute(`INSERT INTO game_announcement
        (id,appid,author_user_id,submission_id,title,content,attempt_id,lease_expires_at,created_at)
        VALUES (?,?,?,?,?,?,?,UTC_TIMESTAMP(3)+INTERVAL 90 SECOND,UTC_TIMESTAMP(3))`,
      [id, appId, userId, submissionId, title, content, attemptId]);
      const item = await this.item(db, appId, id);
      return { item, attempt: { item, openid, attemptId } };
    });
  }

  async retry(appId: string, userId: string, id: string): Promise<AnnouncementAttempt> {
    return this.store.transaction(async db => {
      const openid = await this.admins.lockRootOpenId(appId, userId, db);
      const current = await this.item(db, appId, id);
      if (!current.retryable) throw new ApiError(409, 'ANNOUNCEMENT_STATE_CONFLICT', '通告当前不可重试，请刷新后查看状态');
      const attemptId = newId();
      await db.execute(`UPDATE game_announcement SET status='pending',attempt_id=?,
        lease_expires_at=UTC_TIMESTAMP(3)+INTERVAL 90 SECOND WHERE appid=? AND id=?`, [attemptId, appId, id]);
      return { item: await this.item(db, appId, id), openid, attemptId };
    });
  }

  async finish(appId: string, userId: string, attempt: AnnouncementAttempt, status: ReviewStatus) {
    return this.store.transaction(async db => {
      // Authorization can change during the external moderation request.
      await this.admins.lockRootOpenId(appId, userId, db);
      await db.execute(`UPDATE game_announcement SET status=?,attempt_id=NULL,lease_expires_at=NULL,
        published_at=IF(?='published',UTC_TIMESTAMP(3),NULL)
        WHERE appid=? AND id=? AND status='pending' AND attempt_id=? AND lease_expires_at>UTC_TIMESTAMP(3)`,
      [status, status, appId, attempt.item.id, attempt.attemptId]);
      return this.item(db, appId, attempt.item.id);
    });
  }

  private async item(db: PoolConnection, appId: string, id: string) {
    const [row] = await this.store.rows(
      `SELECT ${adminColumns} FROM game_announcement WHERE appid=? AND id=?`, [appId, id], db);
    if (!row) throw notFound();
    return adminItem(row);
  }
}
