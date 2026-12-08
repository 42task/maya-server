import express, { type Request, type Response, type NextFunction } from 'express';
import QRCode from 'qrcode';
import { timingSafeEqual } from 'node:crypto';
import { ApiError, GAME_ID, hash, secret, metrics, publicUser, stringField, type Store, type Tickets, type WeChat, type RokidVerifier, type Session, type User } from './domain.ts';
import { registerAdminAuth, type AdminLoginOptions } from './admin-auth.ts';

export interface AppOptions { store: Store; tickets: Tickets; wechat: WeChat; rokid?: RokidVerifier; appId: string; publicOrigin: string; adminPassword?: string; adminLogin?: AdminLoginOptions; production?: boolean; trustProxy?: boolean | number; gitCommit?: string }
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

export function createApp(o: AppOptions) {
  const origin = new URL(o.publicOrigin);
  if (origin.origin !== o.publicOrigin || (origin.protocol !== 'https:' && !(['localhost', '127.0.0.1'].includes(origin.hostname) && origin.protocol === 'http:'))) throw new Error('PUBLIC_ORIGIN must be an HTTPS origin (localhost HTTP is allowed)');
  if (!o.adminLogin && (o.adminPassword || '').length < 16) throw new Error('ADMIN_PASSWORD must contain at least 16 characters');
  const app = express(); app.disable('x-powered-by');
  if (typeof o.trustProxy === 'number' && ![0, 1, 2].includes(o.trustProxy)) throw new Error('Only 0, 1 or 2 trusted proxy hops are supported');
  app.set('trust proxy', o.trustProxy === true ? 1 : o.trustProxy || false);
  app.use((_req, res, next) => { res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); next(); });
  app.use(express.json({ limit: '12kb' }));
  app.use((req, _res, next) => {
    if (['POST', 'PATCH'].includes(req.method) && (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body))) return next(new ApiError(415, 'INVALID_JSON', '请提交 JSON 对象'));
    next();
  });
  const route = (method: 'get' | 'post' | 'patch' | 'delete', path: string, handler: (req: Request, res: Response) => Promise<unknown>) => app[method](PREFIX + path, async (req, res) => {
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
  const ipLimit = (req: Request, scope: string, count: number) => o.tickets.limit(scope + ':' + hash(req.ip || 'unknown'), count, 60);

  route('post', '/auth/wechat', async req => {
    await ipLimit(req, 'login', 30); const identity = await o.wechat.login(stringField(req.body.code, '登录凭证', 256));
    // Sharing codes are public attribution metadata, never credentials. Invalid
    // codes do not prevent normal WeChat login and cannot change old attribution.
    const inviteCode = typeof req.body.inviteCode === 'string' && /^[a-f0-9]{32}$/.test(req.body.inviteCode) ? req.body.inviteCode : undefined;
    const user = await o.store.login(o.appId, identity.openid, inviteCode); return { ...(await issue('mini', user.id, 30)), user: publicUser(user) };
  });
  route('get', '/invites', async req => o.store.invites((await account(req, ['mini'])).user.id));
  route('get', '/shares/me', async req => {
    const { user } = await account(req, ['mini']);
    const { inviteCode } = await o.store.invites(user.id);
    const card = await o.store.shareCard(inviteCode, user.id);
    if (!card) throw new Error('Unable to load own share card');
    return card;
  });
  route('get', '/shares/:shareCode', async req => {
    const viewerId = req.headers.authorization ? (await account(req, ['mini'])).user.id : null;
    const card = await o.store.shareCard(shareCode(req.params.shareCode), viewerId);
    if (!card) throw new ApiError(404, 'SHARE_NOT_FOUND', '分享卡片不存在');
    return card;
  });
  route('post', '/shares/:shareCode/likes', async req => {
    const { user } = await account(req, ['mini']);
    await o.tickets.limit('share-like:' + user.id, 30, 60);
    await ipLimit(req, 'share-like', 120);
    return o.store.likeShare(shareCode(req.params.shareCode), user.id);
  });
  route('get', '/me', async req => {
    const { user, session } = await account(req);
    return { user: publicUser(user), rokidBound: session.kind === 'mini' ? await o.store.hasRokidBinding(user.id) : !!session.rokidBindingId };
  });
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
    const accountHash = await verifyRokid(req);
    const binding = await o.tickets.take(hash(ticket));
    if (!binding || Date.parse(binding.expiresAt) <= Date.now()) throw new ApiError(410, 'TICKET_EXPIRED', '二维码已使用或已过期，请在小程序刷新');
    const token = newToken(7);
    const user = await o.store.bindRokid(binding.userId, accountHash, { hash: hash(token.accessToken), expiresAt: token.expiresAt });
    return { ...token, user: publicUser(user), rokidBound: true };
  });
  route('post', '/auth/rokid', async req => {
    await ipLimit(req, 'rokid-login', 30);
    const accountHash = await verifyRokid(req);
    const token = newToken(7);
    const user = await o.store.recoverRokid(accountHash, { hash: hash(token.accessToken), expiresAt: token.expiresAt });
    return { ...token, user: publicUser(user), rokidBound: true };
  });
  route('delete', '/bindings/rokid', async req => {
    const { user, session } = await account(req);
    await o.store.unbindRokid(user.id, session);
    return { ok: true };
  });
  route('post', '/auth/logout', async req => { const s = await bearer(req, ['mini', 'device']); await o.store.revoke(s.hash); return { ok: true }; });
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
    return { runId: await o.store.createRun(user.id, session.hash) };
  });
  route('post', '/runs/:runId/result', async req => {
    const { user, session } = await account(req, ['device']); await o.tickets.limit('result:' + user.id, 30, 60);
    const runId = validId(req.params.runId); const result = metrics(req.body);
    const weekly = await o.store.finishRun(runId, user.id, session.hash, result);
    const [bestScore, board] = await Promise.all([o.store.bestScore(user.id), o.store.leaderboard(user.id, 1)]);
    return { runId, score: result.score, bestScore, rank: board.me?.rank ?? null, weekly };
  });
  route('get', '/leaderboard', async req => {
    if (req.query.gameId && req.query.gameId !== GAME_ID) throw new ApiError(404, 'GAME_NOT_FOUND', '游戏不存在');
    const period = periodParam(req.query.period);
    const metric = req.query.metric ?? 'score';
    if (metric !== 'score' && metric !== 'likes' && metric !== 'invites') throw new ApiError(422, 'INVALID_METRIC', '请选择成绩榜、点赞榜或邀请榜');
    const userId = req.headers.authorization ? (await account(req)).user.id : null;
    const limit = limitParam(req.query.limit, 50, 100);
    const board = metric === 'score' ? await o.store.leaderboard(userId, limit, period) : await o.store.socialLeaderboard(userId, limit, metric, period);
    return { ...board, metric, period };
  });
  route('post', '/admin/login', async (req, res) => {
    if (o.adminLogin) throw new ApiError(404, 'NOT_FOUND', '请使用微信小程序扫码登录');
    sameOrigin(req); await ipLimit(req, 'admin-login', 5);
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (password.length > 1024 || !timingSafeEqual(Buffer.from(hash(password), 'hex'), Buffer.from(hash(o.adminPassword || ''), 'hex'))) throw new ApiError(401, 'ADMIN_LOGIN_FAILED', '管理密码错误');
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
  if (o.adminLogin) registerAdminAuth(app, { appId: o.appId, publicOrigin: o.publicOrigin, tickets: o.tickets, authenticateMini: req => account(req, ['mini']), login: o.adminLogin });
  app.get('/bind', (_req, res) => res.type('html').send('<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>码鸭制造</title><p>请在码鸭制造眼镜游戏内选择「扫码绑定」，扫描小程序中的二维码。</p>'));
  app.get('/health', async (_req, res) => { try { await Promise.all([o.store.ping(), o.tickets.ping()]); res.json({ ok: true, gitCommit: o.gitCommit || 'development' }); } catch { res.status(503).json({ ok: false, gitCommit: o.gitCommit || 'development' }); } });
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', '接口不存在')));
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    const known = error instanceof ApiError; const malformed = error?.type === 'entity.parse.failed'; const large = error?.type === 'entity.too.large';
    res.status(known ? error.status : malformed ? 400 : large ? 413 : 500).json({ error: { code: known ? error.code : malformed ? 'INVALID_JSON' : large ? 'BODY_TOO_LARGE' : 'INTERNAL_ERROR', message: known ? error.message : malformed ? 'JSON 格式无效' : large ? '请求内容过大' : '服务暂时不可用，请稍后重试' } });
  });
  return app;
}
