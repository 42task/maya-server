import { statisticsRange, type adminStatistics } from './admin-statistics.ts';
import { challengeInput } from './weekly-challenge.ts';
import { titleInput } from './achievements.ts';
import { roomInput, upgradeInput } from './workshop.ts';
import express, { type Request, type Response, type NextFunction } from 'express';
import QRCode from 'qrcode';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { ApiError, GAME_ID, weekWindow, AVATAR_ORIGIN, hash, secret, metrics, publicNickname, publicUser, stringField, type Store, type Tickets, type WeChat, type RokidVerifier, type Session, type User } from './domain.ts';
import { registerAdminAuth, type AdminLoginOptions } from './admin-auth.ts';
import { AVATAR_BODY_LIMIT, normalizeAvatar, parseAvatarUpload } from './avatar.ts';
import { saveAvatarProfile, type AvatarStorage } from './avatar-storage.ts';
import type { AvatarUploadStore } from './avatar-upload-store.ts';
import { campaignUpdate } from './campaign.ts';
import { minigameScore, registeredMinigame } from './minigames.ts';
import { campaignRecordUpdate } from './campaign-record.ts';
import { DEVICE_PAIRING_TTL, deviceBodyDigest, deviceHash, deviceKey, devicePairingToken, signatureRequired, verifyDeviceSignature, type DeviceSecurityOptions } from './device-security.ts';
import { feedbackBody, feedbackCursor, feedbackReaction, feedbackSearch, feedbackThreadId, optionalFeedbackCategory, withReplyDeletionPermission, type DesignFeedbackStore, type FeedbackAttempt } from './design-feedback-store.ts';
import { announcementBody, announcementCursor, announcementId, type AnnouncementAttempt, type AnnouncementStore } from './announcement-store.ts';
export type AvatarUploadRepository = Pick<AvatarUploadStore, 'create' | 'claim' | 'finalize' | 'release'>;
export type AnnouncementRepository = Pick<AnnouncementStore, 'list' | 'listAdmin' | 'start' | 'retry' | 'finish'>;
export type DesignFeedbackRepository = Pick<DesignFeedbackStore, 'start' | 'finish' | 'list' | 'replies' | 'remove' | 'react' | 'queue' | 'retry' | 'decide'>;

export interface AppOptions { store: Store; tickets: Tickets; wechat: WeChat; rokid?: RokidVerifier; appId: string; publicOrigin: string; adminPassword?: string; adminLogin?: AdminLoginOptions; production?: boolean; trustProxy?: boolean | number; gitCommit?: string; avatarDecoder?: (data: Buffer) => Promise<Buffer>; avatarStorage?: AvatarStorage; avatarUploads?: AvatarUploadRepository; designFeedback?: DesignFeedbackRepository; announcements?: AnnouncementRepository; deviceSecurity?: DeviceSecurityOptions; statistics?: (range: ReturnType<typeof statisticsRange>) => ReturnType<typeof adminStatistics> }
export function proxyHops(value: string | undefined): 0 | 1 | 2 {
  if (value === undefined) return 0;
  if (!/^[012]$/.test(value)) throw new Error('TRUST_PROXY must be exactly 0, 1 or 2');
  return Number(value) as 0 | 1 | 2;
}
const PREFIX = '/api/v1';
const COOKIE = 'leqi_admin';
const day = 86_400_000;
const leaderboardPageSize = 50;
let activeAvatarUploads = 0;
const uploadingAvatarUsers = new Set<string>();
function acquireAvatarSlot(userId: string) {
  if (activeAvatarUploads >= 2 || uploadingAvatarUsers.has(userId)) throw new ApiError(503, 'AVATAR_BUSY', '头像处理繁忙，请稍后重试');
  activeAvatarUploads++; uploadingAvatarUsers.add(userId);
  return () => { activeAvatarUploads--; uploadingAvatarUsers.delete(userId); };
}
function avatarNickname(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 128 || !value.trim() || [...value.trim()].length > 24 || /[\p{Cc}\p{Cf}]/u.test(value.trim()))
    throw new ApiError(422, 'INVALID_NICKNAME', '昵称须为 1–24 个字符');
  return value.trim();
}
function limitParam(value: unknown, fallback: number, max: number) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d{1,3}$/.test(value) || Number(value) < 1 || Number(value) > max) throw new ApiError(422, 'INVALID_LIMIT', '查询条数无效');
  return Number(value);
}
// Convert a Beijing Monday cursor to the exclusive UTC database boundary.
function cartridgeBefore(value: unknown) {
  const { end } = weekWindow();
  if (value === undefined) return end;
  if (typeof value === 'string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value + 'T00:00:00Z');
    if (date.getUTCDay() === 1 && date.toISOString().slice(0, 10) === value) {
      const boundary = new Date(value + 'T00:00:00+08:00').toISOString();
      return boundary < end ? boundary : end;
    }
  }
  throw new ApiError(422, 'INVALID_BEFORE', '请选择有效的周一日期');
}
function periodParam(value: unknown) {
  const period = value ?? 'all';
  if (period !== 'all' && period !== 'week') throw new ApiError(422, 'INVALID_PERIOD', '请选择总榜或本周榜');
  return period;
}
function validId(value: unknown, numeric = false): string {
  if (typeof value !== 'string' || !(numeric ? /^[1-9]\d{0,18}$/ : /^[a-f0-9]{32}$/).test(value)) throw new ApiError(404, 'NOT_FOUND', '记录不存在');
  return value;
}
function shareCode(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw new ApiError(404, 'SHARE_NOT_FOUND', '分享卡片不存在');
  return value;
}
function deviceIdentifier(body: Record<string, unknown>) {
  const identifier = stringField(body.agentDeviceId, '眼镜设备标识', 255);
  if (/[\s\p{Cc}\p{Cf}]/u.test(String(body.agentDeviceId))) throw new ApiError(422, 'INVALID_INPUT', '眼镜设备标识格式无效');
  return deviceHash(identifier);
}
function bindingTicket(value: unknown) {
  const ticket = stringField(value, '绑定二维码', 64);
  if (!/^[a-f0-9]{64}$/.test(ticket)) throw new ApiError(422, 'INVALID_TICKET', '绑定二维码无效');
  return ticket;
}

export function createApp(o: AppOptions) {
  const origin = new URL(o.publicOrigin);
  if (origin.origin !== o.publicOrigin || (origin.protocol !== 'https:' && !(['localhost', '127.0.0.1'].includes(origin.hostname) && origin.protocol === 'http:'))) throw new Error('PUBLIC_ORIGIN must be an HTTPS origin (localhost HTTP is allowed)');
  if (!o.adminLogin && (o.adminPassword || '').length < 16) throw new Error('ADMIN_PASSWORD must contain at least 16 characters');
  const app = express(); app.disable('x-powered-by');
  if (typeof o.trustProxy === 'number' && ![0, 1, 2].includes(o.trustProxy)) throw new Error('Only 0, 1 or 2 trusted proxy hops are supported');
  app.set('trust proxy', o.trustProxy === true ? 1 : o.trustProxy || false);
  app.use((_req, res, next) => { res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); next(); });
  const ipLimit = (req: Request, scope: string, count: number) => o.tickets.limit(scope + ':' + hash(req.ip || 'unknown'), count, 60);
  // Retired clients may retry indefinitely without an acknowledgement. Discard
  // their request streams before JSON parsing, decompression or account lookup.
  app.post([PREFIX + '/games/:gameId/play-events', PREFIX + '/games/:gameId/telemetry/batches'], (req, res) => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    req.resume();
    res.json({ ok: true });
  });
  const isAvatarUpload = (req: Request) => req.method === 'POST' && req.path === PREFIX + '/me/avatar';
  const bodyDigests = new WeakMap<object, string>();
  const emptyBodyDigest = deviceBodyDigest(Buffer.alloc(0));
  const jsonBody = express.json({ limit: '12kb', verify(req, _res, raw) { bodyDigests.set(req, deviceBodyDigest(raw)); } });
  app.use((req, res, next) => isAvatarUpload(req) ? next() : jsonBody(req, res, next));
  app.use((req, _res, next) => {
    if (isAvatarUpload(req)) return next();
    if (['POST', 'PATCH', 'PUT'].includes(req.method) && (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body))) return next(new ApiError(415, 'INVALID_JSON', '请提交 JSON 对象'));
    next();
  });
  const route = (method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, handler: (req: Request, res: Response) => Promise<unknown>) => app[method](PREFIX + path, async (req, res) => {
    const result = await handler(req, res); if (!res.headersSent) res.json(result);
  });
  const bearer = async (req: Request, kinds: Session['kind'][]): Promise<Session> => {
    const header = req.headers.authorization;
    if (!header || !/^Bearer [a-f0-9]{64}$/.test(header)) throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录或扫码绑定');
    const session = await o.store.session(hash(header.slice(7)));
    if (!session || !kinds.includes(session.kind)) throw new ApiError(401, 'LOGIN_REQUIRED', '登录已失效，请重新登录或扫码绑定');
    return session;
  };
  const account = async (req: Request, kinds: Session['kind'][] = ['mini', 'device']): Promise<{ session: Session; user: User }> => {
    const session = await bearer(req, kinds); const user = session.userId ? await o.store.user(session.userId) : null;
    if (!user) throw new ApiError(401, 'LOGIN_REQUIRED', '账号不存在'); return { session, user };
  };
  const verifyDeviceWrite = (req: Request, session: Session, requireLegacyUpgrade = false) => {
    const digest = bodyDigests.get(req);
    if (session.deviceSigning && !digest && (Number(req.get('Content-Length') || 0) !== 0 || req.get('Transfer-Encoding'))) {
      throw new ApiError(403, 'DEVICE_SIGNATURE_INVALID', '请求正文格式不支持验签');
    }
    return verifyDeviceSignature(o.deviceSecurity, o.publicOrigin, req, session, digest ?? emptyBodyDigest, requireLegacyUpgrade);
  };
  const pairing = () => {
    if (!o.deviceSecurity) throw new ApiError(503, 'DEVICE_PAIRING_UNAVAILABLE', '安全绑定暂不可用，请稍后重试');
    return o.deviceSecurity;
  };
  const allowLegacyEnrollment = () => {
    if (o.deviceSecurity?.requireSignatures) throw signatureRequired();
  };
  const newToken = (days: number) => {
    const token = secret(); const expiresAt = new Date(Date.now() + days * day).toISOString();
    return { accessToken: token, expiresAt };
  };
  const issue = async (kind: Session['kind'], userId: string | null, days: number) => {
    const token = newToken(days);
    await o.store.createSession({ hash: hash(token.accessToken), kind, userId, agentDeviceId: null, expiresAt: token.expiresAt });
    return token;
  };
  const verifyRokid = async (req: Request) => {
    if (!o.rokid) throw new ApiError(503, 'ROKID_NOT_CONFIGURED', '乐奇账号绑定服务尚未配置');
    const accountId = stringField(req.body.accountId, '乐奇账号标识', 255);
    const accountCode = stringField(req.body.accountCode, '乐奇账号验证凭证', 1024);
    if (!await o.rokid.verify(accountId, accountCode)) throw new ApiError(401, 'ROKID_VERIFICATION_FAILED', '乐奇账号验证失败，请重新获取验证凭证');
    return hash('rokid-account:' + accountId);
  };
  const sameOrigin = (req: Request) => { if (req.headers.origin !== o.publicOrigin) throw new ApiError(403, 'INVALID_ORIGIN', '请从管理页面操作'); };
  const cookie = (req: Request) => {
    const values = (req.headers.cookie || '').split(';').map(s => s.trim()).filter(s => s.startsWith(COOKIE + '='));
    const raw = values.length === 1 ? values[0].slice(COOKIE.length + 1) : '';
    return /^[a-f0-9]{64}$/.test(raw) ? raw : '';
  };
  const admin = async (req: Request): Promise<Session> => {
    if (req.method !== 'GET') sameOrigin(req);
    const raw = cookie(req); const session = raw ? await o.store.session(hash(raw)) : null;
    if (!session || session.kind !== 'admin' || (o.adminLogin && !session.userId)) throw new ApiError(401, 'ADMIN_LOGIN_REQUIRED', '请登录管理后台');
    if (o.adminLogin) {
      try { await o.adminLogin.repository.assertAdmin(o.appId, session.userId!); }
      catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'ADMIN_REQUIRED') throw error;
        throw new ApiError(401, 'ADMIN_LOGIN_REQUIRED', '管理权限已变更，请重新登录');
      }
    }
    return session;
  };
  const setAdminCookie = (res: Response, value: string, maxAge: number) => res.cookie(COOKIE, value, { httpOnly: true, secure: origin.protocol === 'https:', sameSite: 'strict', path: PREFIX + '/admin', maxAge });
  const withAvatar = <T extends { avatarUrl?: string | null }>(value: T) => ({ ...value,
    avatarUrl: typeof value.avatarUrl === 'string' && /^\/avatars\/[1-9][0-9]{0,19}\/[a-f0-9]{64}\.webp$/.test(value.avatarUrl) ? AVATAR_ORIGIN + value.avatarUrl : null });
  const publicPlayer = <T extends { nickname: string; avatarUrl?: string | null }>(value: T) =>
    withAvatar({ ...value, nickname: publicNickname(value.nickname) });
  const presentUser = (user: User) => withAvatar(publicUser(user));
  const avatarBody = express.raw({ type: () => true, limit: AVATAR_BODY_LIMIT, inflate: false });

  route('post', '/me/avatar/uploads', async req => {
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('avatar-upload:' + user.id, 5, 60);
    const size = req.body.size, nickname = avatarNickname(req.body.nickname);
    if (!Number.isSafeInteger(size) || size <= 0) throw new ApiError(422, 'INVALID_AVATAR', '头像文件大小无效');
    if (size > 2 * 1024 * 1024) throw new ApiError(413, 'AVATAR_TOO_LARGE', '头像文件不得超过 2 MiB');
    if (!o.avatarStorage || !o.avatarUploads) throw new ApiError(503, 'AVATAR_UNAVAILABLE', '头像存储暂不可用，请稍后重试');
    const intent = await o.avatarUploads.create(user.id, size, nickname);
    let signed;
    try { signed = await o.avatarStorage.signUpload(intent.objectKey, size, intent.expiresAt); }
    catch { throw new ApiError(503, 'AVATAR_UNAVAILABLE', '头像存储暂不可用，请稍后重试'); }
    if (!signed || signed.url !== AVATAR_ORIGIN + '/' || !signed.formFields || typeof signed.formFields !== 'object' || Array.isArray(signed.formFields) ||
      signed.formFields.key !== intent.objectKey || signed.formFields.success_action_status !== '204' ||
      Object.keys(signed.formFields).length > 32 || !Object.values(signed.formFields).every(value => typeof value === 'string'))
      throw new ApiError(503, 'AVATAR_UNAVAILABLE', '头像存储暂不可用，请稍后重试');
    return { uploadId: intent.id, url: signed.url, formFields: signed.formFields, expiresAt: intent.expiresAt, maxBytes: 2 * 1024 * 1024 };
  });
  route('post', '/me/avatar/uploads/:id/complete', async req => {
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('avatar-complete:' + user.id, 10, 60);
    const id = req.params.id;
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new ApiError(404, 'AVATAR_UPLOAD_NOT_FOUND', '头像上传不存在，请重新选择');
    if (!o.avatarStorage || !o.avatarUploads) throw new ApiError(503, 'AVATAR_UNAVAILABLE', '头像存储暂不可用，请稍后重试');
    const releaseSlot = acquireAvatarSlot(user.id);
    try {
      const claim = await o.avatarUploads.claim(user.id, id);
      if (claim.status === 'complete') return { user: presentUser(claim.user) };
      try {
        let raw: Buffer | null;
        try { raw = await o.avatarStorage.get(claim.intent.objectKey); }
        catch { throw new ApiError(503, 'AVATAR_UNAVAILABLE', '头像存储暂不可用，请稍后重试'); }
        if (!raw || !Buffer.isBuffer(raw) || !raw.length) throw new ApiError(422, 'INVALID_AVATAR', '请先完成头像上传');
        if (raw.length > 2 * 1024 * 1024) throw new ApiError(413, 'AVATAR_TOO_LARGE', '头像文件不得超过 2 MiB');
        if (raw.length !== claim.intent.size) throw new ApiError(422, 'INVALID_AVATAR', '头像文件大小不符，请重新选择');
        const data = await (o.avatarDecoder || normalizeAvatar)(raw);
        const saved = await saveAvatarProfile(user.id, data, undefined, { storage: o.avatarStorage, store: {
          saveAvatar: (_userId, digest, objectKey) => o.avatarUploads!.finalize(user.id, id, claim.token, digest, objectKey),
          avatarObjectInUse: objectKey => o.store.avatarObjectInUse(objectKey),
        } });
        try { await o.avatarStorage.delete(claim.intent.objectKey); }
        catch { console.warn('Avatar raw object cleanup did not complete.'); }
        return { user: presentUser(saved) };
      } catch (error) {
        try { await o.avatarUploads.release(user.id, id, claim.token); } catch { /* The lease can expire and be reclaimed. */ }
        if (error instanceof ApiError && error.code === 'AVATAR_UPLOAD_CONFLICT') throw new ApiError(503, 'AVATAR_BUSY', '头像处理状态已变化，请稍后重试');
        throw error;
      }
    } finally { releaseSlot(); }
  });

  route('post', '/me/avatar', async (req, res) => {
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('avatar-upload:' + user.id, 5, 60);
    // Reserve capacity before reading raw bodies, not only before native decode.
    const releaseSlot = acquireAvatarSlot(user.id);
    try {
      if (!o.avatarStorage) throw new ApiError(503, 'AVATAR_UNAVAILABLE', '头像存储暂不可用，请稍后重试');
      if (!req.is('multipart/form-data')) throw new ApiError(415, 'UNSUPPORTED_AVATAR_TYPE', '请上传 JPEG、PNG 或 WebP 头像');
      await new Promise<void>((resolve, reject) => avatarBody(req, res, error => {
        if (!error) return resolve();
        reject(error.type === 'entity.too.large' ? new ApiError(413, 'AVATAR_TOO_LARGE', '头像文件不得超过 2 MiB') :
          new ApiError(error.status === 415 ? 415 : 422, error.status === 415 ? 'UNSUPPORTED_AVATAR_TYPE' : 'INVALID_AVATAR', '头像上传内容无效'));
      }));
      const upload = await parseAvatarUpload(req.headers['content-type'] || '', req.body);
      const nickname = avatarNickname(upload.nickname);
      const data = await (o.avatarDecoder || normalizeAvatar)(upload.data);
      return { user: presentUser(await saveAvatarProfile(user.id, data, nickname, { store: o.store, storage: o.avatarStorage })) };
    } finally {
      releaseSlot();
    }
  });
  route('get', '/avatars/:filename', async (req, res) => {
    const match = typeof req.params.filename === 'string' && /^([a-f0-9]{64})\.webp$/.exec(req.params.filename);
    const reference = match ? await o.store.avatar(match[1]) : null;
    if (!reference) throw new ApiError(404, 'AVATAR_NOT_FOUND', '头像不存在');
    if (!o.avatarStorage) throw new ApiError(503, 'AVATAR_UNAVAILABLE', '头像存储暂不可用，请稍后重试');
    let data: Buffer | null;
    try { data = await o.avatarStorage.get(reference.objectKey); }
    catch { throw new ApiError(502, 'AVATAR_UNAVAILABLE', '头像暂不可用，请稍后重试'); }
    if (!data) throw new ApiError(404, 'AVATAR_NOT_FOUND', '头像不存在');
    if (!Buffer.isBuffer(data) || data.length < 12 || data.length > 256 * 1024 || data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WEBP')
      throw new ApiError(502, 'AVATAR_UNAVAILABLE', '头像暂不可用，请稍后重试');
    res.set({ 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' }).send(data);
  });

  route('post', '/auth/wechat', async req => {
    await ipLimit(req, 'login', 30); const identity = await o.wechat.login(stringField(req.body.code, '登录凭证', 256));
    // Sharing codes are public attribution metadata, never credentials. Invalid
    // codes do not prevent normal WeChat login and cannot change old attribution.
    const inviteCode = typeof req.body.inviteCode === 'string' && /^[a-f0-9]{32}$/.test(req.body.inviteCode) ? req.body.inviteCode : undefined;
    const user = await o.store.login(o.appId, identity.openid, inviteCode); return { ...(await issue('mini', user.id, 30)), user: presentUser(user) };
  });
  route('get', '/invites', async req => o.store.invites((await account(req, ['mini'])).user.id));
  route('get', '/shares/me', async req => {
    const { user } = await account(req, ['mini']);
    const { inviteCode } = await o.store.invites(user.id);
    const card = await o.store.shareCard(inviteCode, user.id);
    if (!card) throw new Error('Unable to load own share card');
    return publicPlayer(card);
  });
  route('get', '/shares/:shareCode', async req => {
    const viewerId = req.headers.authorization ? (await account(req, ['mini'])).user.id : null;
    const card = await o.store.shareCard(shareCode(req.params.shareCode), viewerId);
    if (!card) throw new ApiError(404, 'SHARE_NOT_FOUND', '分享卡片不存在');
    return publicPlayer(card);
  });
  route('post', '/shares/:shareCode/likes', async req => {
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('share-like:' + user.id, 30, 60);
    await ipLimit(req, 'share-like', 120);
    return publicPlayer(await o.store.likeShare(shareCode(req.params.shareCode), user.id));
  });
  route('get', '/me', async req => {
    const { user, session } = await account(req);
    const profile = presentUser(user);
    if (session.kind === 'mini') {
      const [rokidBound, deviceBound, stats] = await Promise.all([
        o.store.hasRokidBinding(user.id), o.store.hasDeviceBinding(user.id), o.store.personalStats(user.id),
      ]);
      return { user: profile, rokidBound, deviceBound, bound: rokidBound || deviceBound, ...stats };
    }
    const rokidBound = !!session.rokidBindingId, deviceBound = !!session.deviceBindingId;
    return { user: profile, rokidBound, deviceBound, bound: rokidBound || deviceBound };
  });
  route('patch', '/me', async req => {
    const { user } = await account(req, ['mini']);
    const nickname = stringField(req.body.nickname, '昵称', 128);
    if ([...nickname].length > 24 || /[\p{Cc}\p{Cf}]/u.test(nickname)) throw new ApiError(422, 'INVALID_NICKNAME', '昵称须为 1–24 个字符');
    return { user: presentUser(await o.store.updateNickname(user.id, nickname)) };
  });
  route('post', '/auth/phone', async req => {
    const { user } = await account(req, ['mini']); await o.tickets.limit('phone:' + user.id, 10, 60);
    const phone = await o.wechat.phone(stringField(req.body.code, '微信手机号授权凭证', 256));
    return { user: presentUser(await o.store.updatePhone(user.id, phone)) };
  });
  route('post', '/bindings', async req => {
    const { user } = await account(req, ['mini']);
    if (!user.phone) throw new ApiError(403, 'PHONE_REQUIRED', '请先完成微信手机号授权');
    await o.tickets.limit('bind:' + user.id, 5, 60);
    if (req.body.secure !== undefined && typeof req.body.secure !== 'boolean') throw new ApiError(422, 'INVALID_INPUT', '绑定模式无效');
    const secure = req.body.secure === true;
    if (!secure) allowLegacyEnrollment();
    const ticket = secret(); const expiresAt = new Date(Date.now() + DEVICE_PAIRING_TTL * 1000).toISOString();
    const qrText = o.publicOrigin + '/bind?ticket=' + ticket + (secure ? '&mode=secure' : '');
    const qr = await QRCode.toBuffer(qrText, { errorCorrectionLevel: 'M', width: 360, margin: 4 });
    if (secure) await pairing().repository.createSecureDeviceTicket(user.id, hash(ticket), expiresAt);
    else await o.tickets.put(hash(ticket), { userId: user.id, expiresAt }, DEVICE_PAIRING_TTL);
    return { qrText, expiresAt, qrPngBase64: qr.toString('base64') };
  });
  route('post', '/bindings/claim', async req => {
    allowLegacyEnrollment();
    await ipLimit(req, 'claim', 30); const ticket = bindingTicket(req.body.ticket);
    const accountHash = await verifyRokid(req);
    const binding = await o.tickets.take(hash(ticket));
    if (!binding || Date.parse(binding.expiresAt) <= Date.now()) throw new ApiError(410, 'TICKET_EXPIRED', '二维码已使用或已过期，请在小程序刷新');
    const token = newToken(7);
    const user = await o.store.bindRokid(binding.userId, accountHash, { hash: hash(token.accessToken), expiresAt: token.expiresAt });
    return { ...token, user: presentUser(user), rokidBound: true };
  });
  route('post', '/auth/rokid', async req => {
    allowLegacyEnrollment();
    await ipLimit(req, 'rokid-login', 30);
    const accountHash = await verifyRokid(req);
    const token = newToken(7);
    const user = await o.store.recoverRokid(accountHash, { hash: hash(token.accessToken), expiresAt: token.expiresAt });
    return { ...token, user: presentUser(user), rokidBound: true };
  });
  route('post', '/bindings/device/claim', async req => {
    allowLegacyEnrollment();
    await ipLimit(req, 'device-claim', 30);
    const ticket = bindingTicket(req.body.ticket);
    const device = deviceIdentifier(req.body);
    const binding = await o.tickets.take(hash(ticket));
    if (!binding || Date.parse(binding.expiresAt) <= Date.now()) throw new ApiError(410, 'TICKET_EXPIRED', '二维码已使用或已过期，请在小程序刷新');
    // The QR proves the WeChat owner's authorization. navigator.id only labels
    // the device; it is never accepted as a login or recovery credential.
    const token = newToken(180);
    const user = await o.store.bindDevice(binding.userId, device, { hash: hash(token.accessToken), expiresAt: token.expiresAt });
    return { ...token, user: presentUser(user), deviceBound: true };
  });
  route('post', '/bindings/device/pending', async req => {
    const { repository } = pairing();
    await ipLimit(req, 'secure-device-start', 30);
    const device = deviceIdentifier(req.body);
    const source = req.body.ticket === undefined
      ? { session: await bearer(req, ['device']) }
      : { ticketHash: hash(bindingTicket(req.body.ticket)) };
    const claimSecret = secret();
    const { requestId, confirmationCode, expiresAt } = await repository.createDeviceRequest(
      randomBytes(16).toString('hex'), hash(claimSecret), device, source,
    );
    return { requestId, claimSecret, confirmationCode, expiresAt };
  });
  route('post', '/bindings/device/pending/list', async req => {
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('secure-device-list:' + user.id, 90, 60);
    const ticketHash = req.body.ticket === undefined ? undefined : hash(bindingTicket(req.body.ticket));
    return { items: await pairing().repository.listDeviceRequests(user.id, ticketHash) };
  });
  route('post', '/bindings/device/pending/:requestId/confirm', async req => {
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('secure-device-confirm:' + user.id, 20, 60);
    await pairing().repository.confirmDeviceRequest(user.id, validId(req.params.requestId));
    return { status: 'confirmed' };
  });
  route('post', '/bindings/device/pending/:requestId/redeem', async req => {
    const { repository, masterKey } = pairing();
    const requestId = validId(req.params.requestId);
    const claimSecret = stringField(req.body.claimSecret, '绑定领取凭证', 64);
    if (!/^[a-f0-9]{64}$/.test(claimSecret)) throw new ApiError(422, 'INVALID_INPUT', '绑定领取凭证格式无效');
    await ipLimit(req, 'secure-device-redeem', 240);
    await o.tickets.limit('secure-device-redeem:' + requestId + ':' + hash(claimSecret), 90, 60);
    const upgradeSession = req.get('Authorization') ? await bearer(req, ['device']) : null;
    const accessToken = devicePairingToken(masterKey, requestId, claimSecret);
    const result = await repository.redeemDeviceRequest(requestId, hash(claimSecret), {
      hash: hash(accessToken), expiresAt: new Date(Date.now() + 180 * day).toISOString(),
    }, upgradeSession);
    if (result.status === 'pending') return result;
    return { status: 'confirmed',
      accessToken: result.kind === 'upgrade' ? req.get('Authorization')!.slice(7) : accessToken,
      user: presentUser(result.user), expiresAt: result.expiresAt, deviceBound: true,
      bindingId: result.bindingId, signingKey: deviceKey(masterKey, result.bindingId).toString('hex') };
  });
  route('delete', '/bindings/rokid', async req => {
    const { user, session } = await account(req);
    await verifyDeviceWrite(req, session);
    await o.store.unbindRokid(user.id, session);
    return { ok: true };
  });
  route('delete', '/bindings/device', async req => {
    const { user, session } = await account(req);
    const signed = await verifyDeviceWrite(req, session);
    await o.store.unbindDevice(user.id, session, signed);
    return { ok: true };
  });
  route('post', '/auth/logout', async req => {
    const session = await bearer(req, ['mini', 'device']);
    const signed = await verifyDeviceWrite(req, session);
    await o.store.revoke(session.hash, session.kind === 'device' ? signed : undefined);
    return { ok: true };
  });
  route('get', '/games/:gameId/minigames', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req);
    await o.tickets.limit('minigames-read:' + user.id, 60, 60);
    return { items: await o.store.minigames(user.id) };
  });
  route('put', '/games/:gameId/minigames/:minigameId/record', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const item = registeredMinigame(req.params.minigameId);
    const { user, session } = await account(req, ['device']);
    const signed = await verifyDeviceWrite(req, session, true);
    await o.tickets.limit('minigames-record:' + user.id, 120, 60);
    return o.store.saveMinigameRecord(user.id, session, item.id, minigameScore(req.body), signed);
  });
  route('get', '/games/:gameId/campaign-record', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req);
    await o.tickets.limit('campaign-record-read:' + user.id, 60, 60);
    return { record: await o.store.campaignRecord(user.id) };
  });
  route('put', '/games/:gameId/campaign-record', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user, session } = await account(req, ['device']);
    const signed = await verifyDeviceWrite(req, session, true);
    await o.tickets.limit('campaign-record-save:' + user.id, 120, 60);
    return o.store.saveCampaignRecord(user.id, session, campaignRecordUpdate(req.body), signed);
  });
  route('get', '/games/:gameId/campaign', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user, session } = await account(req, ['device']);
    await o.tickets.limit('campaign-read:' + user.id, 60, 60);
    return o.store.campaign(user.id, session);
  });
  route('put', '/games/:gameId/campaign', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user, session } = await account(req, ['device']);
    const signed = await verifyDeviceWrite(req, session, true);
    await o.tickets.limit('campaign-save:' + user.id, 120, 60);
    return o.store.saveCampaign(user.id, session, campaignUpdate(req.body), signed);
  });
  const feedbackStore = () => {
    if (!o.designFeedback) throw new ApiError(503, 'DESIGN_FEEDBACK_UNAVAILABLE', '留言板暂不可用，请稍后再试');
    return o.designFeedback;
  };
  async function checkModeratedText(content: string, openid: string) {
    try { return await o.wechat.checkText?.(content, openid); }
    catch {
      // Persist a private error state. Provider details may include user data.
      return undefined;
    }
  }
  async function moderateFeedback(repository: DesignFeedbackRepository, attempt: FeedbackAttempt) {
    const title = attempt.item.title === null ? '' : `[title]${attempt.item.title}\n`;
    const result = await checkModeratedText(`[nickname]${attempt.nickname}\n${title}[content]${attempt.item.content}`, attempt.openid);
    const status = result === 'pass' ? 'approved' : result === 'risky' ? 'rejected' : result === 'review' ? 'review' : 'error';
    return repository.finish(attempt, status);
  }
  async function submitFeedback(userId: string, body: Record<string, unknown>) {
    await o.tickets.limit('design-feedback-write:' + userId, 5, 60);
    const { content, submissionId, parentId, title, category } = feedbackBody(body);
    const repository = feedbackStore();
    const { item, attempt } = await repository.start(o.appId, userId, content, submissionId, parentId, title, category);
    return { item: attempt ? await moderateFeedback(repository, attempt) : item };
  }
  async function feedbackViewer(req: Request, activity: 'read' | 'search', count: number) {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const userId = req.headers.authorization === undefined ? null : (await account(req, ['mini'])).user.id;
    const scope = 'design-feedback-' + activity;
    if (userId === null) await ipLimit(req, scope + '-anonymous', count);
    else await o.tickets.limit(scope + ':' + userId, count, 60);
    return userId;
  }
  route('get', '/games/:gameId/design-feedback', async req => {
    const userId = await feedbackViewer(req, 'read', 60);
    return feedbackStore().list(o.appId, userId, undefined, feedbackCursor(req.query.cursor), optionalFeedbackCategory(req.query.category));
  });
  route('get', '/games/:gameId/design-feedback/:id/replies', async req => {
    const userId = await feedbackViewer(req, 'read', 60);
    return feedbackStore().replies(o.appId, userId, feedbackThreadId(req.params.id), feedbackCursor(req.query.cursor));
  });
  route('post', '/games/:gameId/design-feedback', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req, ['mini']);
    const { item } = await submitFeedback(user.id, req.body);
    return { item: withReplyDeletionPermission(item) };
  });
  route('post', '/games/:gameId/design-feedback/search', async req => {
    const userId = await feedbackViewer(req, 'search', 30);
    const search = feedbackSearch(req.body);
    if (search.kind === 'phone' && userId === null) {
      throw new ApiError(401, 'DESIGN_FEEDBACK_SEARCH_LOGIN_REQUIRED', '请先微信登录后搜索手机号');
    }
    return feedbackStore().list(o.appId, userId, search, feedbackCursor(req.body.cursor), optionalFeedbackCategory(req.body.category));
  });
  route('delete', '/games/:gameId/design-feedback/:id', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('design-feedback-delete:' + user.id, 20, 60);
    return feedbackStore().remove(o.appId, user.id, feedbackThreadId(req.params.id));
  });
  route('post', '/games/:gameId/design-feedback/:id/reaction', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('design-feedback-reaction:' + user.id, 30, 60);
    return feedbackStore().react(o.appId, user.id, validId(req.params.id), feedbackReaction(req.body));
  });
  const announcementStore = () => {
    if (!o.announcements) throw new ApiError(503, 'ANNOUNCEMENT_UNAVAILABLE', '通告暂不可用，请稍后再试');
    return o.announcements;
  };
  route('get', '/games/:gameId/announcements', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    await ipLimit(req, 'announcement-read', 60);
    return announcementStore().list(o.appId, announcementCursor(req.query.cursor));
  });

  route('get', '/games/:gameId/cartridges', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('cartridges:' + user.id, 60, 60);
    return o.store.cartridges(user.id, cartridgeBefore(req.query.before));
  });
  route('get', '/games/:gameId/growth', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('growth:' + user.id, 60, 60);
    return o.store.progress(user.id);
  });
  route('post', '/games/:gameId/growth/room', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('room:' + user.id, 30, 60);
    return o.store.progress(user.id, { room: roomInput(req.body?.room) });
  });
  route('post', '/games/:gameId/growth/challenge', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('challenge:' + user.id, 30, 60);
    const challenge = challengeInput(req.body?.kind, req.body?.goal, req.body?.weekStartsAt, req.body?.previous);
    return o.store.progress(user.id, { challenge });
  });
  route('post', '/games/:gameId/growth/title', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('title:' + user.id, 30, 60);
    return o.store.progress(user.id, { titleId: titleInput(req.body?.titleId) });
  });
  route('post', '/games/:gameId/growth/upgrade', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('upgrade:' + user.id, 30, 60);
    return o.store.progress(user.id, upgradeInput(req.body?.previous, req.body?.part));
  });
  route('get', '/games/:gameId/runs', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user } = await account(req);
    await o.tickets.limit('personal-runs:' + user.id, 60, 60);
    const period = periodParam(req.query.period);
    const limit = limitParam(req.query.limit, 20, 100);
    return { period, items: await o.store.personalRuns(user.id, limit, period) };
  });
  route('post', '/games/:gameId/runs', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user, session } = await account(req, ['device']); await o.tickets.limit('run:' + user.id, 20, 60);
    const signed = await verifyDeviceWrite(req, session, true);
    return { runId: await o.store.createRun(user.id, session.hash, signed) };
  });
  route('post', '/runs/:runId/result', async req => {
    const { user, session } = await account(req, ['device']); await o.tickets.limit('result:' + user.id, 30, 60);
    const signed = await verifyDeviceWrite(req, session, true);
    const runId = validId(req.params.runId); const result = metrics(req.body);
    const weekly = await o.store.finishRun(runId, user.id, session.hash, result, signed);
    // Settlement is committed. A slow or unavailable optional hint must not turn it into a retry.
    const hint = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([o.store.resultChallenge(user.id, runId, weekly),
          new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 250); })]);
      } catch { return null; } finally { clearTimeout(timer); }
    };
    const [bestScore, board, challenge] = await Promise.all([o.store.bestScore(user.id), o.store.leaderboard(user.id, 1), hint()]);
    return { runId, score: result.score, bestScore, rank: board.me?.rank ?? null, weekly, cartridgeSaved: true,
      ...(challenge ? { challenge } : {}) };
  });
  async function hasLeaderboardCallPermission(userId: string) {
    if (!o.adminLogin) return false;
    try {
      await o.adminLogin.repository.assertAdmin(o.appId, userId);
      return true;
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'ADMIN_REQUIRED') throw error;
      return false;
    }
  }

  route('get', '/leaderboard', async req => {
    if (req.query.gameId && req.query.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const period = periodParam(req.query.period);
    const metric = req.query.metric ?? 'score';
    if (metric !== 'score' && metric !== 'likes' && metric !== 'invites') throw new ApiError(422, 'INVALID_METRIC', '请选择成绩榜、点赞榜或邀请榜');
    const viewer = req.headers.authorization ? await account(req) : null;
    const userId = viewer?.user.id ?? null;
    const includeSelfForAppId = viewer?.session.kind === 'mini' && req.query.includeSelf === 'true' ? o.appId : undefined;
    const limit = limitParam(req.query.limit, leaderboardPageSize, 100);
    const board = metric === 'score' ? await o.store.leaderboard(userId, limit, period, includeSelfForAppId)
      : await o.store.socialLeaderboard(userId, limit, metric, period, includeSelfForAppId);
    const canCallPlayers = Boolean(metric !== 'likes' && userId && includeSelfForAppId && await hasLeaderboardCallPermission(userId));
    const repository = o.adminLogin?.repository;
    const phones = repository && userId && canCallPlayers && req.query.includeContacts === 'true'
      ? await repository.leaderboardPlayerPhones(o.appId, userId, board.items.slice(0, leaderboardPageSize).map(row => row.userId))
      : null;
    const items = board.items.map(row => {
      const phoneNumber = phones?.get(row.userId);
      return publicPlayer(phoneNumber ? { ...row, phoneNumber } : row);
    });
    return { ...board, ...(canCallPlayers ? { canCallPlayers: true } : {}),
      items, me: board.me ? publicPlayer(board.me) : null, metric, period };
  });
  route('post', '/leaderboard/players/:id/phone', async req => {
    const { user } = await account(req, ['mini']);
    const repository = o.adminLogin?.repository;
    if (!repository || !await hasLeaderboardCallPermission(user.id)) {
      throw new ApiError(403, 'ADMIN_REQUIRED', '只有 Root 可以拨打榜单玩家电话');
    }
    await o.tickets.limit('leaderboard-phone:' + user.id, 10, 60);
    const { metric, period } = req.body;
    if (metric !== 'score' && metric !== 'invites') throw new ApiError(422, 'INVALID_METRIC', '请选择成绩榜或邀请榜');
    if (period !== 'all' && period !== 'week') throw new ApiError(422, 'INVALID_PERIOD', '请选择总榜或本周榜');
    const targetId = req.params.id;
    const unavailable = () => new ApiError(404, 'LEADERBOARD_PLAYER_UNAVAILABLE', '当前榜单玩家暂无可拨打的号码');
    if (typeof targetId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(targetId) || targetId === user.id) throw unavailable();
    const board = metric === 'score' ? await o.store.leaderboard(user.id, leaderboardPageSize, period, o.appId)
      : await o.store.socialLeaderboard(user.id, leaderboardPageSize, 'invites', period, o.appId);
    if (!board.items.some(item => item.userId === targetId)) throw unavailable();
    const phoneNumber = await repository.leaderboardPlayerPhone(o.appId, user.id, targetId);
    if (!phoneNumber) throw unavailable();
    return { phoneNumber };
  });
  route('post', '/admin/login', async (req, res) => {
    if (o.adminLogin) throw new ApiError(404, 'NOT_FOUND', '请使用微信小程序扫码登录');
    sameOrigin(req); await ipLimit(req, 'admin-login', 5);
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (password.length > 1024 || !timingSafeEqual(Buffer.from(hash(password), 'hex'), Buffer.from(hash(o.adminPassword || ''), 'hex'))) throw new ApiError(401, 'ADMIN_LOGIN_FAILED', '管理密码错误');
    const previous = cookie(req); if (previous) await o.store.revoke(hash(previous));
    const session = await issue('admin', null, 1 / 3); setAdminCookie(res, session.accessToken, day / 3); return { ok: true };
  });
  const canManageAnnouncements = Boolean(o.adminLogin && o.announcements);
  route('get', '/admin/session', async req => {
    await admin(req);
    return { ok: true, ...(canManageAnnouncements ? { canManageAnnouncements: true } : {}) };
  });

  async function announcementRoot(req: Request) {
    const session = await admin(req);
    if (!o.adminLogin || session.userId === null) {
      throw new ApiError(403, 'ANNOUNCEMENT_ROOT_REQUIRED', '请使用 Root 微信账号扫码登录后管理通告');
    }
    return { userId: session.userId, hash: session.hash };
  }
  async function announcementWrite<T>(req: Request, operation: (userId: string) => Promise<T>) {
    const { userId } = await announcementRoot(req);
    await o.tickets.limit('announcement-write:' + userId, 10, 60);
    try {
      return await operation(userId);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'ADMIN_REQUIRED') throw error;
      throw new ApiError(401, 'ADMIN_LOGIN_REQUIRED', '管理权限已变更，请重新登录');
    }
  }
  async function moderateAnnouncement(repository: AnnouncementRepository, userId: string, attempt: AnnouncementAttempt) {
    const result = await checkModeratedText(`[title]${attempt.item.title}\n[content]${attempt.item.content}`, attempt.openid);
    const status = result === 'pass' ? 'published' : result === 'risky' ? 'rejected' : result === 'review' ? 'review' : 'error';
    return repository.finish(o.appId, userId, attempt, status);
  }
  route('get', '/admin/announcements', async req => {
    const { hash: sessionHash } = await announcementRoot(req);
    await o.tickets.limit('announcement-admin-read:' + sessionHash, 60, 60);
    return announcementStore().listAdmin(o.appId, announcementCursor(req.query.cursor));
  });
  route('post', '/admin/announcements', req => announcementWrite(req, async userId => {
    const { title, content, submissionId } = announcementBody(req.body);
    const repository = announcementStore();
    const { item, attempt } = await repository.start(o.appId, userId, title, content, submissionId);
    return { item: attempt ? await moderateAnnouncement(repository, userId, attempt) : item };
  }));
  route('post', '/admin/announcements/:id/retry', req => announcementWrite(req, async userId => {
    const repository = announcementStore();
    const attempt = await repository.retry(o.appId, userId, announcementId(req.params.id));
    return { item: await moderateAnnouncement(repository, userId, attempt) };
  }));
  route('post', '/admin/logout', async (req, res) => { const s = await admin(req); await o.store.revoke(s.hash); setAdminCookie(res, '', 0); return { ok: true }; });
  route('get', '/admin/overview', async req => { await admin(req); return o.store.overview(); });
  route('get', '/admin/statistics', async req => {
    const session = await admin(req);
    const range = statisticsRange(req.query);
    await o.tickets.limit('admin-statistics:' + (session.userId || session.hash), 12, 60);
    if (!o.statistics) throw new ApiError(503, 'STATISTICS_UNAVAILABLE', '统计暂不可用');
    return o.statistics(range);
  });
  route('get', '/admin/users', async req => { await admin(req); return { items: (await o.store.users(limitParam(req.query.limit, 100, 100))).map(u => ({ ...presentUser(u), invitedCount: u.invitedCount ?? 0, createdAt: u.createdAt, minigameRecords: u.minigameRecords ?? [] })) }; });
  route('get', '/admin/runs', async req => {
    await admin(req); return { items: (await o.store.runs(limitParam(req.query.limit, 100, 100))).map(r => withAvatar({ id: r.id, userId: r.userId, nickname: r.nickname, score: r.score, status: r.status, createdAt: r.createdAt, avatarUrl: r.avatarUrl })) };
  });
  route('post', '/admin/runs/:id/void', async req => {
    const s = await admin(req); await o.store.voidRun(validId(req.params.id), stringField(req.body.reason, '作废理由', 256), s.hash); return { ok: true };
  });
  route('get', '/admin/design-feedback', async req => {
    await admin(req);
    const category = optionalFeedbackCategory(req.query.category);
    return { items: await feedbackStore().queue(o.appId, limitParam(req.query.limit, 50, 100), category) };
  });
  route('get', '/admin/design-feedback/board', async req => {
    const session = await admin(req);
    return feedbackStore().list(o.appId, session.userId, undefined, feedbackCursor(req.query.cursor));
  });
  route('get', '/admin/design-feedback/:id/replies', async req => {
    const session = await admin(req);
    return feedbackStore().replies(o.appId, session.userId, feedbackThreadId(req.params.id), feedbackCursor(req.query.cursor));
  });
  route('post', '/admin/design-feedback', async req => {
    const session = await admin(req);
    if (!session.userId) throw new ApiError(403, 'DESIGN_FEEDBACK_MINI_ACCOUNT_REQUIRED', '请使用已绑定眼镜的微信小程序账号登录');
    return submitFeedback(session.userId, req.body);
  });
  route('post', '/admin/design-feedback/search', async req => {
    const session = await admin(req);
    await o.tickets.limit('design-feedback-search-admin:' + session.hash, 30, 60);
    return feedbackStore().list(o.appId, session.userId, feedbackSearch(req.body), feedbackCursor(req.body.cursor));
  });
  route('post', '/admin/design-feedback/:id/:action', async req => {
    const session = await admin(req);
    const id = validId(req.params.id), action = req.params.action;
    const repository = feedbackStore();
    if (action === 'retry') {
      await o.tickets.limit('design-feedback-review:' + session.hash, 20, 60);
      const attempt = await repository.retry(o.appId, id, session.hash);
      return { item: await moderateFeedback(repository, attempt) };
    }
    if (action === 'approve' || action === 'reject') return { item: await repository.decide(o.appId, id, action, session.hash) };
    throw new ApiError(404, 'NOT_FOUND', '接口不存在');
  });
  route('post', '/admin/sessions/revoke-user', async req => { await admin(req); await o.store.revokeDevices(validId(req.body.userId, true)); return { ok: true }; });
  if (o.adminLogin) registerAdminAuth(app, { appId: o.appId, publicOrigin: o.publicOrigin, tickets: o.tickets, authenticateMini: req => account(req, ['mini']), login: o.adminLogin, canManageAnnouncements });
  app.get('/bind', (_req, res) => res.type('html').send('<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>码鸭制造</title><p>请在码鸭制造眼镜游戏内选择「扫码绑定」，扫描小程序中的二维码。</p>'));
  app.get('/health', async (_req, res) => { try { await Promise.all([o.store.ping(), o.tickets.ping()]); res.json({ ok: true, gitCommit: o.gitCommit || 'development' }); } catch { res.status(503).json({ ok: false, gitCommit: o.gitCommit || 'development' }); } });
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', '接口不存在')));
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    const known = error instanceof ApiError; const malformed = error?.type === 'entity.parse.failed'; const large = error?.type === 'entity.too.large';
    res.status(known ? error.status : malformed ? 400 : large ? 413 : 500).json({ error: { code: known ? error.code : malformed ? 'INVALID_JSON' : large ? 'BODY_TOO_LARGE' : 'INTERNAL_ERROR', message: known ? error.message : malformed ? 'JSON 格式无效' : large ? '请求内容过大' : '服务暂时不可用，请稍后重试' } });
  });
  return app;
}
