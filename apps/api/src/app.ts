import express, { type Request, type Response, type NextFunction } from 'express';
import QRCode from 'qrcode';
import { timingSafeEqual } from 'node:crypto';
import { ApiError, GAME_ID, hash, secret, metrics, publicUser, stringField, type Store, type Tickets, type WeChat, type Session, type User } from './domain.ts';

export interface AppOptions { store: Store; tickets: Tickets; wechat: WeChat; appId: string; publicOrigin: string; adminPassword: string; production?: boolean; trustProxy?: boolean | number; gitCommit?: string }
export function proxyHops(value: string | undefined): 0 | 1 | 2 {
  if (value === undefined) return 0;
  if (!/^[012]$/.test(value)) throw new Error('TRUST_PROXY must be exactly 0, 1 or 2');
  return Number(value) as 0 | 1 | 2;
}
const PREFIX = '/api/v1';
const COOKIE = 'leqi_admin';
const day = 86_400_000;
function limitParam(value: unknown, fallback: number, max: number) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d{1,3}$/.test(value) || Number(value) < 1 || Number(value) > max) throw new ApiError(422, 'INVALID_LIMIT', '查询条数无效');
  return Number(value);
}
function validId(value: unknown, numeric = false): string {
  if (typeof value !== 'string' || !(numeric ? /^[1-9]\d{0,18}$/ : /^[a-f0-9]{32}$/).test(value)) throw new ApiError(404, 'NOT_FOUND', '记录不存在');
  return value;
}

export function createApp(o: AppOptions) {
  const origin = new URL(o.publicOrigin);
  if (origin.origin !== o.publicOrigin || (origin.protocol !== 'https:' && !(['localhost', '127.0.0.1'].includes(origin.hostname) && origin.protocol === 'http:'))) throw new Error('PUBLIC_ORIGIN must be an HTTPS origin (localhost HTTP is allowed)');
  if (o.adminPassword.length < 16) throw new Error('ADMIN_PASSWORD must contain at least 16 characters');
  const app = express(); app.disable('x-powered-by');
  if (typeof o.trustProxy === 'number' && ![0, 1, 2].includes(o.trustProxy)) throw new Error('Only 0, 1 or 2 trusted proxy hops are supported');
  app.set('trust proxy', o.trustProxy === true ? 1 : o.trustProxy || false);
  app.use((_req, res, next) => { res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); next(); });
  app.use(express.json({ limit: '12kb' }));
  app.use((req, _res, next) => {
    if (['POST', 'PATCH'].includes(req.method) && (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body))) return next(new ApiError(415, 'INVALID_JSON', '请提交 JSON 对象'));
    next();
  });
  const route = (method: 'get' | 'post' | 'patch', path: string, handler: (req: Request, res: Response) => Promise<unknown>) => app[method](PREFIX + path, async (req, res) => {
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
  const issue = async (kind: Session['kind'], userId: string | null, days: number, agentDeviceId: string | null = null) => {
    const token = secret(); const expiresAt = new Date(Date.now() + days * day).toISOString();
    await o.store.createSession({ hash: hash(token), kind, userId, agentDeviceId, expiresAt }); return { accessToken: token, expiresAt };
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
    if (!session || session.kind !== 'admin') throw new ApiError(401, 'ADMIN_LOGIN_REQUIRED', '请登录管理后台'); return session;
  };
  const setAdminCookie = (res: Response, value: string, maxAge: number) => res.cookie(COOKIE, value, { httpOnly: true, secure: origin.protocol === 'https:', sameSite: 'strict', path: PREFIX + '/admin', maxAge });
  const ipLimit = (req: Request, scope: string, count: number) => o.tickets.limit(scope + ':' + hash(req.ip || 'unknown'), count, 60);

  route('post', '/auth/wechat', async req => {
    await ipLimit(req, 'login', 30); const identity = await o.wechat.login(stringField(req.body.code, '登录凭证', 256));
    // Sharing codes are public attribution metadata, never credentials. Invalid
    // codes do not prevent normal WeChat login and cannot change old attribution.
    const inviteCode = typeof req.body.inviteCode === 'string' && /^[a-f0-9]{32}$/.test(req.body.inviteCode) ? req.body.inviteCode : undefined;
    const user = await o.store.login(o.appId, identity.openid, inviteCode); return { ...(await issue('mini', user.id, 30)), user: publicUser(user) };
  });
  route('get', '/invites', async req => o.store.invites((await account(req, ['mini'])).user.id));
  route('get', '/me', async req => ({ user: publicUser((await account(req)).user) }));
  route('patch', '/me', async req => {
    const { user } = await account(req, ['mini']);
    const nickname = stringField(req.body.nickname, '昵称', 128);
    if ([...nickname].length > 24 || /[\p{Cc}\p{Cf}]/u.test(nickname)) throw new ApiError(422, 'INVALID_NICKNAME', '昵称须为 1–24 个字符');
    return { user: publicUser(await o.store.updateNickname(user.id, nickname)) };
  });
  route('post', '/auth/phone', async req => {
    const { user } = await account(req, ['mini']); await o.tickets.limit('phone:' + user.id, 10, 60);
    const phone = await o.wechat.phone(stringField(req.body.code, '微信手机号授权凭证', 256));
    return { user: publicUser(await o.store.updatePhone(user.id, phone)) };
  });
  route('post', '/bindings', async req => {
    const { user } = await account(req, ['mini']);
    if (!user.phone) throw new ApiError(403, 'PHONE_REQUIRED', '请先完成微信手机号授权');
    await o.tickets.limit('bind:' + user.id, 5, 60);
    const ticket = secret(); const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const qrText = o.publicOrigin + '/bind?ticket=' + ticket;
    const qr = await QRCode.toBuffer(qrText, { errorCorrectionLevel: 'M', width: 360, margin: 4 });
    await o.tickets.put(hash(ticket), { userId: user.id, expiresAt }, 120);
    return { qrText, expiresAt, qrPngBase64: qr.toString('base64') };
  });
  route('post', '/bindings/claim', async req => {
    await ipLimit(req, 'claim', 30); const ticket = stringField(req.body.ticket, '绑定二维码', 64);
    if (!/^[a-f0-9]{64}$/.test(ticket)) throw new ApiError(422, 'INVALID_TICKET', '绑定二维码无效');
    const device = req.body.agentDeviceId;
    if (typeof device !== 'string' || device.length > 255) throw new ApiError(422, 'INVALID_DEVICE', '眼镜标识格式无效');
    const binding = await o.tickets.take(hash(ticket));
    if (!binding || Date.parse(binding.expiresAt) <= Date.now()) throw new ApiError(410, 'TICKET_EXPIRED', '二维码已使用或已过期，请在小程序刷新');
    const user = await o.store.user(binding.userId);
    if (!user?.phone) throw new ApiError(403, 'PHONE_REQUIRED', '账号尚未授权手机号');
    return { ...(await issue('device', user.id, 7, device || null)), user: publicUser(user) };
  });
  route('post', '/auth/logout', async req => { const s = await bearer(req, ['mini', 'device']); await o.store.revoke(s.hash); return { ok: true }; });
  route('post', '/games/:gameId/runs', async req => {
    if (req.params.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const { user, session } = await account(req, ['device']); await o.tickets.limit('run:' + user.id, 20, 60);
    return { runId: await o.store.createRun(user.id, session.hash) };
  });
  route('post', '/runs/:runId/result', async req => {
    const { user, session } = await account(req, ['device']); await o.tickets.limit('result:' + user.id, 30, 60);
    const runId = validId(req.params.runId); const result = metrics(req.body);
    await o.store.finishRun(runId, user.id, session.hash, result);
    const rank = (await o.store.leaderboard(user.id, 1)).me;
    return { runId, score: result.score, bestScore: rank?.score ?? 0, rank: rank?.rank ?? null };
  });
  route('get', '/leaderboard', async req => {
    if (req.query.gameId && req.query.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const period = req.query.period ?? 'all';
    if (period !== 'all' && period !== 'week') throw new ApiError(422, 'INVALID_PERIOD', '请选择总榜或本周榜');
    const userId = req.headers.authorization ? (await account(req)).user.id : null;
    return { ...(await o.store.leaderboard(userId, limitParam(req.query.limit, 50, 100), period)), period };
  });
  route('post', '/admin/login', async (req, res) => {
    sameOrigin(req); await ipLimit(req, 'admin-login', 5);
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (password.length > 1024 || !timingSafeEqual(Buffer.from(hash(password), 'hex'), Buffer.from(hash(o.adminPassword), 'hex'))) throw new ApiError(401, 'ADMIN_LOGIN_FAILED', '管理密码错误');
    const previous = cookie(req); if (previous) await o.store.revoke(hash(previous));
    const session = await issue('admin', null, 1 / 3); setAdminCookie(res, session.accessToken, day / 3); return { ok: true };
  });
  route('get', '/admin/session', async req => { await admin(req); return { ok: true }; });
  route('post', '/admin/logout', async (req, res) => { const s = await admin(req); await o.store.revoke(s.hash); setAdminCookie(res, '', 0); return { ok: true }; });
  route('get', '/admin/overview', async req => { await admin(req); return o.store.overview(); });
  route('get', '/admin/users', async req => { await admin(req); return { items: (await o.store.users(limitParam(req.query.limit, 100, 100))).map(u => ({ ...publicUser(u), invitedCount: u.invitedCount ?? 0, createdAt: u.createdAt })) }; });
  route('get', '/admin/runs', async req => {
    await admin(req); return { items: (await o.store.runs(limitParam(req.query.limit, 100, 100))).map(r => ({ id: r.id, userId: r.userId, nickname: r.nickname, score: r.score, status: r.status, createdAt: r.createdAt })) };
  });
  route('post', '/admin/runs/:id/void', async req => {
    const s = await admin(req); await o.store.voidRun(validId(req.params.id), stringField(req.body.reason, '作废理由', 256), s.hash); return { ok: true };
  });
  route('post', '/admin/sessions/revoke-user', async req => { await admin(req); await o.store.revokeDevices(validId(req.body.userId, true)); return { ok: true }; });
  app.get('/bind', (_req, res) => res.type('html').send('<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>码鸭制造</title><p>请在码鸭制造眼镜游戏内选择「扫码绑定」，扫描小程序中的二维码。</p>'));
  app.get('/health', async (_req, res) => { try { await Promise.all([o.store.ping(), o.tickets.ping()]); res.json({ ok: true, gitCommit: o.gitCommit || 'development' }); } catch { res.status(503).json({ ok: false, gitCommit: o.gitCommit || 'development' }); } });
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', '接口不存在')));
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    const known = error instanceof ApiError; const malformed = error?.type === 'entity.parse.failed'; const large = error?.type === 'entity.too.large';
    res.status(known ? error.status : malformed ? 400 : large ? 413 : 500).json({ error: { code: known ? error.code : malformed ? 'INVALID_JSON' : large ? 'BODY_TOO_LARGE' : 'INTERNAL_ERROR', message: known ? error.message : malformed ? 'JSON 格式无效' : large ? '请求内容过大' : '服务暂时不可用，请稍后重试' } });
  });
  return app;
}
