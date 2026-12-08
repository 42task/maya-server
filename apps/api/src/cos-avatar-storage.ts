import COS from 'cos-nodejs-sdk-v5';
import { createHash, createHmac } from 'node:crypto';
import { ApiError } from './domain.ts';
import type { AvatarStorage } from './avatar-storage.ts';

export const COS_AVATAR_BUCKET = 'maya-avatars-1251022382';
export const COS_AVATAR_REGION = 'ap-nanjing';
export const COS_AVATAR_ROLE = 'maya-avatar-writer';
export const COS_AVATAR_ORIGIN = `https://${COS_AVATAR_BUCKET}.cos.${COS_AVATAR_REGION}.myqcloud.com`;
const METADATA_URL = `http://169.254.0.23/latest/meta-data/cam/security-credentials/${COS_AVATAR_ROLE}`;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const MAX_CANONICAL_BYTES = 256 * 1024;
const UPLOAD_SECONDS = 300;
const EXPIRY_MARGIN_SECONDS = 30;
const REFRESH_MARGIN_SECONDS = UPLOAD_SECONDS + EXPIRY_MARGIN_SECONDS;
const METADATA_BYTES = 16 * 1024;
const rawKey = /^avatar-uploads\/[1-9][0-9]{0,19}\/[a-f0-9]{32}$/;
const canonicalKey = /^avatars\/[1-9][0-9]{0,19}\/[a-f0-9]{64}\.webp$/;

export interface CosTemporaryCredentials {
  TmpSecretId: string;
  TmpSecretKey: string;
  Token: string;
  ExpiredTime: number;
}
export type CredentialProvider = () => Promise<CosTemporaryCredentials>;
type MetadataRequest = (url: string, init?: RequestInit) => Promise<Response>;
type ObjectParameters = { Bucket: string; Region: string; Key: string };
export interface CosAvatarClient {
  putObject(params: ObjectParameters & { Body: Buffer; ContentLength: number; ContentType: string; CacheControl: string; ServerSideEncryption: string }): Promise<unknown>;
  getObject(params: ObjectParameters & { Range: string }): Promise<{ Body: Buffer }>;
  deleteObject(params: ObjectParameters): Promise<unknown>;
}
export interface CosAvatarStorageOptions {
  credentialProvider?: CredentialProvider;
  client?: CosAvatarClient;
  metadataRequest?: MetadataRequest;
  now?: () => number;
}

const unavailable = () => new ApiError(503, 'AVATAR_UNAVAILABLE', '头像存储暂不可用，请稍后重试');
const isCredentialString = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && /^[\x21-\x7e]+$/.test(value);
function credentials(value: unknown, now: number): CosTemporaryCredentials {
  if (!value || typeof value !== 'object') throw unavailable();
  const c = value as Record<string, unknown>;
  if (!isCredentialString(c.TmpSecretId, 256) || !isCredentialString(c.TmpSecretKey, 256) || !isCredentialString(c.Token, 12 * 1024) ||
    !Number.isSafeInteger(c.ExpiredTime) || Number(c.ExpiredTime) <= Math.floor(now / 1000) + EXPIRY_MARGIN_SECONDS) throw unavailable();
  return Object.freeze({ TmpSecretId: c.TmpSecretId, TmpSecretKey: c.TmpSecretKey, Token: c.Token, ExpiredTime: Number(c.ExpiredTime) });
}

async function metadataJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) throw unavailable();
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > METADATA_BYTES)) {
    await response.body.cancel().catch(() => undefined);
    throw unavailable();
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > METADATA_BYTES) throw unavailable();
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } finally { await reader.cancel().catch(() => undefined); }
}

/** Tencent CVM's documented metadata protocol is a direct local HTTP GET.
 * Its returned STS Token is a COS credential, not an IMDS access token. */
export function createCvmRoleCredentialProvider({ request = fetch, now = Date.now }: { request?: MetadataRequest; now?: () => number } = {}): CredentialProvider {
  let cached: CosTemporaryCredentials | undefined;
  let refreshing: Promise<CosTemporaryCredentials> | undefined;
  return async () => {
    if (cached && cached.ExpiredTime > Math.floor(now() / 1000) + REFRESH_MARGIN_SECONDS) return cached;
    if (!refreshing) {
      refreshing = (async () => {
        try {
          const response = await request(METADATA_URL, { method: 'GET', redirect: 'error', cache: 'no-store',
            signal: AbortSignal.timeout(2000), headers: { Accept: 'application/json' } });
          const data = await metadataJson(response);
          if (!data || typeof data !== 'object' || (data as Record<string, unknown>).Code !== 'Success') throw unavailable();
          cached = credentials(data, now());
          return cached;
        } catch { throw unavailable(); }
      })();
    }
    const pending = refreshing;
    try { return await pending; }
    finally { if (refreshing === pending) refreshing = undefined; }
  };
}

export class CosAvatarStorage implements AvatarStorage {
  private readonly credentialProvider: CredentialProvider;
  private readonly clientOverride: CosAvatarClient | undefined;
  private readonly now: () => number;
  constructor(options: CosAvatarStorageOptions = {}) {
    this.now = options.now ?? Date.now;
    this.credentialProvider = options.credentialProvider ?? createCvmRoleCredentialProvider({ request: options.metadataRequest, now: this.now });
    this.clientOverride = options.client;
  }
  private async currentCredentials() {
    try { return credentials(await this.credentialProvider(), this.now()); }
    catch { throw unavailable(); }
  }
  private async client(): Promise<CosAvatarClient> {
    if (this.clientOverride) return this.clientOverride;
    // Await credentials before constructing the SDK. Its getAuthorization
    // callback has no standard error channel and its Timeout starts after it.
    const c = await this.currentCredentials();
    return new COS({ SecretId: c.TmpSecretId, SecretKey: c.TmpSecretKey, SecurityToken: c.Token,
      Protocol: 'https:', Timeout: 10_000, FollowRedirect: false, ChunkRetryTimes: 0 });
  }
  async signUpload(key: string, size: number, expiresAt: string): Promise<{ url: string; formFields: Record<string, string> }> {
    try {
      const now = this.now(), expiry = Date.parse(expiresAt);
      if (!rawKey.test(key) || !Number.isSafeInteger(size) || size < 1 || size > MAX_UPLOAD_BYTES ||
        !Number.isFinite(expiry) || expiry <= now || expiry > now + UPLOAD_SECONDS * 1000) throw unavailable();
      const c = await this.currentCredentials();
      const start = Math.floor(now / 1000), end = Math.floor(expiry / 1000);
      if (end <= start || end > c.ExpiredTime - EXPIRY_MARGIN_SECONDS) throw unavailable();
      const keyTime = `${start};${end}`;
      // Inherit the private bucket ACL; no object-ACL management permission is
      // needed for the unvalidated staging object.
      const formFields: Record<string, string> = {
        key, 'Content-Type': 'application/octet-stream',
        'x-cos-server-side-encryption': 'AES256', 'x-cos-forbid-overwrite': 'true',
        'success_action_status': '204', 'q-sign-algorithm': 'sha1', 'q-ak': c.TmpSecretId,
        'q-key-time': keyTime, 'x-cos-security-token': c.Token,
      };
      const policy = JSON.stringify({ expiration: new Date(end * 1000).toISOString(), conditions: [
        { bucket: COS_AVATAR_BUCKET }, { key }, ['content-length-range', size, size],
        { 'Content-Type': formFields['Content-Type'] },
        { 'x-cos-server-side-encryption': 'AES256' }, { 'x-cos-forbid-overwrite': 'true' },
        { success_action_status: '204' }, { 'q-sign-algorithm': 'sha1' },
        { 'q-ak': c.TmpSecretId }, { 'q-sign-time': keyTime }, { 'x-cos-security-token': c.Token },
      ] });
      const signKey = createHmac('sha1', c.TmpSecretKey).update(keyTime).digest('hex');
      const stringToSign = createHash('sha1').update(policy).digest('hex');
      formFields.policy = Buffer.from(policy, 'utf8').toString('base64');
      // Both intermediate digests are hex TEXT, not binary digest bytes.
      formFields['q-signature'] = createHmac('sha1', signKey).update(stringToSign).digest('hex');
      return { url: COS_AVATAR_ORIGIN + '/', formFields };
    } catch { throw unavailable(); }
  }
  async put(key: string, data: Buffer): Promise<void> {
    try {
      if (!canonicalKey.test(key) || !Buffer.isBuffer(data) || data.length < 12 || data.length > MAX_CANONICAL_BYTES ||
        data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WEBP') throw unavailable();
      await (await this.client()).putObject({ Bucket: COS_AVATAR_BUCKET, Region: COS_AVATAR_REGION, Key: key,
        Body: data, ContentLength: data.length, ContentType: 'image/webp', CacheControl: 'public,max-age=300', ServerSideEncryption: 'AES256' });
    } catch { throw unavailable(); }
  }
  async get(key: string): Promise<Buffer | null> {
    if (!rawKey.test(key) && !canonicalKey.test(key)) throw unavailable();
    try {
      // Inclusive end obtains at most 2 MiB + 1 byte so oversized objects can be
      // rejected without an unbounded download, even if policy use was bypassed.
      const result = await (await this.client()).getObject({ Bucket: COS_AVATAR_BUCKET, Region: COS_AVATAR_REGION, Key: key, Range: `bytes=0-${MAX_UPLOAD_BYTES}` });
      if (!Buffer.isBuffer(result.Body) || result.Body.length > MAX_UPLOAD_BYTES) throw unavailable();
      return result.Body;
    } catch (error) {
      if (error && typeof error === 'object' && (error as { statusCode?: unknown }).statusCode === 404) return null;
      throw unavailable();
    }
  }
  async delete(key: string): Promise<void> {
    try {
      if (!rawKey.test(key) && !canonicalKey.test(key)) throw unavailable();
      await (await this.client()).deleteObject({ Bucket: COS_AVATAR_BUCKET, Region: COS_AVATAR_REGION, Key: key });
    } catch { throw unavailable(); }
  }
}

export function createCosAvatarStorageFromEnv(env: Record<string, string | undefined> = process.env, options: CosAvatarStorageOptions = {}): AvatarStorage | undefined {
  const values = [env.AVATAR_COS_BUCKET, env.AVATAR_COS_REGION, env.AVATAR_COS_ROLE_NAME];
  if (values.every(value => value === undefined || value === '')) return undefined;
  if (values[0] !== COS_AVATAR_BUCKET || values[1] !== COS_AVATAR_REGION || values[2] !== COS_AVATAR_ROLE) throw new Error('Invalid avatar COS configuration');
  return new CosAvatarStorage(options);
}
