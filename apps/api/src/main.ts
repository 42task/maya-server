import 'dotenv/config';
import { adminStatistics } from './admin-statistics.ts';
import { schedulePlayEventCleanup } from './play-events.ts';
import { createApp, proxyHops } from './app.ts';
import { MysqlStore } from './store.ts';
import { DevicePairingStore } from './device-pairing-store.ts';
import { deviceSecurityConfig } from './device-security.ts';
import { RedisTickets } from './tickets.ts';
import { WeChatHttp } from './wechat.ts';
import { RokidHttp } from './rokid.ts';
import { AdminLoginStore } from './admin-login-store.ts';
import { adminLoginEnv, rootPhone } from './admin-auth.ts';
import { AvatarUploadStore } from './avatar-upload-store.ts';
import { createCosAvatarStorageFromEnv } from './cos-avatar-storage.ts';
import { AnnouncementStore } from './announcement-store.ts';
import { GameplayTelemetryStore } from './gameplay-telemetry.ts';
import { DesignFeedbackStore } from './design-feedback-store.ts';
const appId = process.env.WECHAT_APP_ID || '';
const appSecret = process.env.WECHAT_APP_SECRET || '';
const trustedProxyHops = proxyHops(process.env.TRUST_PROXY);
const gitCommit = process.env.GIT_COMMIT || 'development';
const developerSk = process.env.ROKID_DEVELOPER_SK?.trim();
const configuredRootPhone = rootPhone(process.env.ROOT_PHONE);
const loginEnv = adminLoginEnv(process.env.ADMIN_LOGIN_ENV_VERSION);
if (!/^(development|[0-9a-f]{40})$/.test(gitCommit)) throw new Error('GIT_COMMIT must be a full Git commit or development');
if (!/^wx[0-9a-f]{16}$/i.test(appId) || !appSecret) throw new Error('Configure the new mini program WECHAT_APP_ID and WECHAT_APP_SECRET');
const store = new MysqlStore(); const tickets = new RedisTickets(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
await store.ping(); await tickets.connect();
const wechat = new WeChatHttp(appId, appSecret);
const admins = new AdminLoginStore(store.pool);
const gameplayTelemetry = new GameplayTelemetryStore(store);
const app = createApp({ store, tickets, wechat, rokid: developerSk ? new RokidHttp(developerSk) : undefined, appId, publicOrigin: process.env.PUBLIC_ORIGIN || '',
  deviceSecurity: { ...deviceSecurityConfig(process.env, appSecret),
    repository: new DevicePairingStore(store), reserveNonce: tickets.reserveDeviceNonce.bind(tickets) },
  avatarStorage: createCosAvatarStorageFromEnv(process.env), avatarUploads: new AvatarUploadStore(store),
  designFeedback: new DesignFeedbackStore(store, appSecret),
  announcements: new AnnouncementStore(store, admins, appSecret),
  gameplayTelemetry,
  statistics: range => adminStatistics(store, appId, range),
  adminLogin: { repository: admins, codeProvider: wechat, rootPhone: configuredRootPhone, envVersion: loginEnv },
  production: process.env.NODE_ENV === 'production', trustProxy: trustedProxyHops, gitCommit });
const server = app.listen(Number(process.env.PORT || 8080), process.env.HOST || '0.0.0.0', () => console.log('Maya API listening'));
const stopPlayCleanup = schedulePlayEventCleanup(store.pool);
let telemetryCleanup: Promise<unknown> | undefined;
const pruneTelemetry = () => {
  telemetryCleanup ??= gameplayTelemetry.pruneExpired(appId)
    .catch(() => console.warn('Gameplay telemetry cleanup did not complete.'))
    .finally(() => { telemetryCleanup = undefined; });
};
pruneTelemetry();
const telemetryCleanupTimer = setInterval(pruneTelemetry, 60_000).unref();
const stop = () => {
  stopPlayCleanup();
  clearInterval(telemetryCleanupTimer);
  server.close(async () => {
    await telemetryCleanup;
    await Promise.allSettled([store.pool.end(), tickets.client.close()]);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', stop); process.on('SIGINT', stop);
