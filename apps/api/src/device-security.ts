import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { ApiError, hash, type Session, type SessionToken, type User } from './domain.ts';

export const DEVICE_PAIRING_TTL = 120;
const SIGNATURE_SKEW = 120;
const hex64 = /^[a-f0-9]{64}$/;

export interface PendingDeviceRequest {
  requestId: string;
  confirmationCode: string;
  expiresAt: string;
  kind: 'bind' | 'upgrade';
}

export type DeviceRequestSource = { ticketHash: string } | { session: Session };

export interface DevicePairingRepository {
  createSecureDeviceTicket(userId: string, ticketHash: string, expiresAt: string): Promise<void>;
  createDeviceRequest(requestId: string, claimHash: string, deviceHash: string, source: DeviceRequestSource): Promise<PendingDeviceRequest>;
  listDeviceRequests(userId: string, ticketHash?: string): Promise<PendingDeviceRequest[]>;
  confirmDeviceRequest(userId: string, requestId: string): Promise<void>;
  redeemDeviceRequest(requestId: string, claimHash: string, newToken: SessionToken, upgradeSession: Session | null): Promise<
    { status: 'pending' } | { status: 'confirmed'; user: User; bindingId: string; expiresAt: string; kind: PendingDeviceRequest['kind'] }
  >;
}

export interface DeviceSecurityOptions {
  repository: DevicePairingRepository;
  masterKey: Buffer;
  requireSignatures: boolean;
  reserveNonce(bindingId: string, nonce: string, ttl: number): Promise<boolean>;
}

export function deviceSecurityConfig(env: NodeJS.ProcessEnv, appSecret: string) {
  const configuredKey = env.DEVICE_SIGNING_SECRET?.trim();
  if (configuredKey && !hex64.test(configuredKey)) throw new Error('DEVICE_SIGNING_SECRET must be 64 lowercase hex characters');
  const enforcement = env.DEVICE_SIGNING_REQUIRED?.trim() || 'false';
  if (enforcement !== 'true' && enforcement !== 'false') throw new Error('DEVICE_SIGNING_REQUIRED must be true or false');
  const masterKey = configuredKey ? Buffer.from(configuredKey, 'hex') :
    createHmac('sha256', appSecret).update('leqi-device-master-v1').digest();
  return { masterKey, requireSignatures: enforcement === 'true' };
}

function derive(masterKey: Buffer, purpose: string, fields: string[]) {
  return createHmac('sha256', masterKey).update(JSON.stringify([purpose, ...fields]), 'utf8').digest();
}

export function deviceKey(masterKey: Buffer, bindingId: string) {
  return derive(masterKey, 'leqi-device-signing-key-v1', [bindingId]);
}

export function devicePairingToken(masterKey: Buffer, requestId: string, claimSecret: string) {
  return derive(masterKey, 'leqi-device-pairing-session-v1', [requestId, claimSecret]).toString('hex');
}

export function deviceBodyDigest(rawBody: Buffer) {
  return createHash('sha256').update(rawBody).digest('hex');
}

export const signatureRequired = () => new ApiError(403, 'DEVICE_SIGNATURE_REQUIRED', '请更新眼镜应用并在小程序确认安全绑定');

export async function verifyDeviceSignature(
  options: DeviceSecurityOptions | undefined, publicOrigin: string, req: Request,
  session: Session, rawBodyDigest: string, requireLegacyUpgrade: boolean,
): Promise<boolean> {
  if (session.kind !== 'device') return false;
  if (!session.deviceSigning) {
    if (requireLegacyUpgrade && options?.requireSignatures) throw signatureRequired();
    return false;
  }
  if (!options || !session.deviceBindingId) throw signatureRequired();
  const timestamp = req.get('X-Device-Timestamp');
  const nonce = req.get('X-Device-Nonce');
  const proof = req.get('X-Device-Signature');
  if (!timestamp || !/^[1-9][0-9]{0,10}$/.test(timestamp) || !nonce || !/^[a-f0-9]{32}$/.test(nonce) || !proof || !hex64.test(proof)) {
    throw signatureRequired();
  }
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > SIGNATURE_SKEW) {
    throw new ApiError(403, 'DEVICE_SIGNATURE_EXPIRED', '请求时间无效，请检查眼镜时间后重试');
  }
  const encoding = req.get('Content-Encoding');
  if (encoding && encoding.toLowerCase() !== 'identity') {
    throw new ApiError(403, 'DEVICE_SIGNATURE_INVALID', '请求正文编码不支持验签');
  }
  const body = JSON.stringify(['leqi-device-v1', publicOrigin, req.method.toUpperCase(), req.originalUrl, rawBodyDigest,
    session.deviceBindingId, timestamp, nonce]);
  const expected = createHmac('sha256', deviceKey(options.masterKey, session.deviceBindingId)).update(body, 'utf8').digest();
  if (!timingSafeEqual(expected, Buffer.from(proof, 'hex'))) {
    throw new ApiError(403, 'DEVICE_SIGNATURE_INVALID', '眼镜请求签名无效，请重新确认绑定');
  }
  // Signed timestamps can be ahead of this instance's clock. Keep the
  // nonce through the entire acceptance interval, across all API instances.
  if (!await options.reserveNonce(session.deviceBindingId, nonce, 2 * SIGNATURE_SKEW + 1)) {
    throw new ApiError(403, 'DEVICE_SIGNATURE_REPLAY', '请求已接收，请重新发送');
  }
  return true;
}

export function deviceHash(agentDeviceId: string) {
  return hash('agent-device:' + agentDeviceId);
}
