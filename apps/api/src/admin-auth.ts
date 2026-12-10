import type { Express, Request, Response } from 'express';
import { randomBytes, randomInt } from 'node:crypto';
import { normalizePhone, ApiError, hash, secret, type Session, type Tickets, type User } from './domain.ts';
import type { AdminLoginStore, CachedAdminQr } from './admin-login-store.ts';

export type AdminLoginRepository = Pick<AdminLoginStore,
  'authority' | 'bootstrap' | 'assertAdmin' | 'leaderboardPlayerPhone' | 'leaderboardPlayerPhones' |
  'createChallenge' | 'challenge' | 'cacheQr' | 'scan' | 'confirm' | 'consume'>;
export type AdminLoginEnv = 'release' | 'trial' | 'develop';
export interface AdminCodeProvider { adminLoginCode(scene: string, env: AdminLoginEnv): Promise<CachedAdminQr> }
export interface AdminLoginOptions {
  repository: AdminLoginRepository;
  codeProvider: AdminCodeProvider;
  rootPhone?: string;
  envVersion?: AdminLoginEnv;
}
const BASE = '/api/v1/admin/auth';
const BROWSER_COOKIE = 'maya_admin_browser';
const ADMIN_COOKIE = 'leqi_admin';
const SESSION_MS = 8 * 60 * 60_000;
const CHALLENGE_MS = 5 * 60_000;

export function rootPhone(value: string | undefined): string | undefined {
  if (value === undefined || !value.trim()) return undefined;
  const normal = normalizePhone(value);
  if (!normal) throw new Error('ROOT_PHONE must be a verified phone in E.164 format or an 11-digit mainland China number');
  return normal;
}
export function adminLoginEnv(value: string | undefined): AdminLoginEnv {
  if (value === undefined || value === '') return 'release';
  if (value !== 'release' && value !== 'trial' && value !== 'develop') throw new Error('ADMIN_LOGIN_ENV_VERSION must be release, trial or develop');
  return value;
}
function cookie(req: Request, name: string) {
  const header = req.headers.cookie || '';
  if (header.length > 8192) return '';
  const values = header.split(';').map(part => part.trim()).filter(part => part.startsWith(name + '='));
  const value = values.length === 1 ? values[0].slice(name.length + 1) : '';
  return /^[a-f0-9]{64}$/.test(value) ? value : '';
}
function id(req: Request): string {
  const value = req.params.id;
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw new ApiError(404, 'ADMIN_CHALLENGE_NOT_FOUND', '登录二维码不存在');
  return value;
}

export function registerAdminAuth(app: Express, options: {
  appId: string;
  publicOrigin: string;
  tickets: Tickets;
  authenticateMini: (req: Request) => Promise<{ session: Session; user: User }>;
  login: AdminLoginOptions;
  canManageAnnouncements?: boolean;
}) {
  const { repository, codeProvider, rootPhone: configuredPhone, envVersion = 'release' } = options.login;
  const secure = new URL(options.publicOrigin).protocol === 'https:';
  const inflightCodes = new Map<string, Promise<CachedAdminQr>>();
  const sameOrigin = (req: Request) => {
    if (req.headers.origin !== options.publicOrigin) throw new ApiError(403, 'INVALID_ORIGIN', '请从管理页面操作');
  };
  const browser = (req: Request) => {
    const raw = cookie(req, BROWSER_COOKIE);
    if (!raw) throw new ApiError(401, 'ADMIN_BROWSER_MISMATCH', '请在生成二维码的浏览器继续登录');
    return hash(raw);
  };
  const setCookie = (res: Response, name: string, value: string, maxAge: number, path: string) => {
    res.cookie(name, value, { httpOnly: true, secure, sameSite: 'strict', path, maxAge });
  };
  const miniAdmin = async (req: Request, scope: 'scan' | 'confirm') => {
    const { user } = await options.authenticateMini(req);
    await options.tickets.limit('admin-qr-' + scope + ':' + user.id, 30, 60);
    if (!user.phone) throw new ApiError(403, 'PHONE_REQUIRED', '请先完成微信手机号授权');
    await repository.bootstrap(options.appId, configuredPhone);
    await repository.assertAdmin(options.appId, user.id);
    return user;
  };
  const status = (challenge: { status: string; expiresAt: string }) => ({ status: challenge.status, expiresAt: challenge.expiresAt });

  app.post(BASE + '/challenges', async (req, res) => {
    sameOrigin(req);
    await options.tickets.limit('admin-qr-create:' + hash(req.ip || 'unknown'), 5, 60);
    const authority = await repository.authority(options.appId);
    if ((!authority && !configuredPhone) || (authority && !authority.active))
      throw new ApiError(503, 'ADMIN_CONFIGURATION', '管理员登录尚未配置，请联系部署管理员');
    const raw = cookie(req, BROWSER_COOKIE) || secret();
    const challenge = await repository.createChallenge({
      id: randomBytes(16).toString('hex'), browserHash: hash(raw), appId: options.appId,
      origin: options.publicOrigin, confirmationCode: String(randomInt(1_000_000)).padStart(6, '0'),
    });
    setCookie(res, BROWSER_COOKIE, raw, CHALLENGE_MS, BASE);
    res.json({ id: challenge.id, expiresAt: challenge.expiresAt, confirmationCode: challenge.confirmationCode, qrcodeUrl: BASE + '/challenges/' + challenge.id + '/qrcode' });
  });
  app.get(BASE + '/challenges/:id', async (req, res) => {
    const browserHash = browser(req);
    await options.tickets.limit('admin-qr-status:' + browserHash, 120, 60);
    res.json(status(await repository.challenge(id(req), browserHash, options.appId, options.publicOrigin)));
  });
  app.get(BASE + '/challenges/:id/qrcode', async (req, res) => {
    const challengeId = id(req), browserHash = browser(req);
    await options.tickets.limit('admin-qr-image:' + browserHash, 20, 60);
    const cached = await repository.cacheQr(challengeId, browserHash, options.appId, options.publicOrigin);
    let image = cached;
    if (!image) {
      let pending = inflightCodes.get(challengeId);
      if (!pending) {
        pending = codeProvider.adminLoginCode(challengeId, envVersion);
        inflightCodes.set(challengeId, pending);
      }
      try { image = await pending; }
      finally { if (inflightCodes.get(challengeId) === pending) inflightCodes.delete(challengeId); }
      // Recheck the browser binding and lifetime after the upstream call.
      image = await repository.cacheQr(challengeId, browserHash, options.appId, options.publicOrigin, image);
    }
    if (!image) throw new ApiError(502, 'WECHAT_QR_UNAVAILABLE', '登录二维码暂时不可用，请刷新');
    res.set({ 'Content-Type': image.contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).send(image.bytes);
  });
  app.post(BASE + '/challenges/:id/scan', async (req, res) => {
    const user = await miniAdmin(req, 'scan');
    const challenge = await repository.scan(id(req), user.id, options.appId);
    res.json({ ...status(challenge), origin: challenge.origin, confirmationCode: challenge.confirmationCode });
  });
  app.post(BASE + '/challenges/:id/confirm', async (req, res) => {
    const user = await miniAdmin(req, 'confirm');
    if (typeof req.body.approved !== 'boolean') throw new ApiError(422, 'ADMIN_INVALID_INPUT', '请选择确认或取消登录');
    res.json(status(await repository.confirm(id(req), user.id, options.appId, req.body.approved)));
  });
  app.post(BASE + '/challenges/:id/consume', async (req, res) => {
    sameOrigin(req);
    const browserHash = browser(req);
    await options.tickets.limit('admin-qr-consume:' + browserHash, 10, 60);
    const token = secret(), expiresAt = new Date(Date.now() + SESSION_MS).toISOString();
    const previous = cookie(req, ADMIN_COOKIE);
    await repository.consume({ id: id(req), browserHash, appId: options.appId, origin: options.publicOrigin,
      sessionHash: hash(token), expiresAt, ...(previous ? { previousSessionHash: hash(previous) } : {}) });
    setCookie(res, ADMIN_COOKIE, token, SESSION_MS, '/api/v1/admin');
    setCookie(res, BROWSER_COOKIE, '', 0, BASE);
    res.json({ ok: true, ...(options.canManageAnnouncements ? { canManageAnnouncements: true } : {}) });
  });
}
