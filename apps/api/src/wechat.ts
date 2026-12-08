import { ApiError, type WeChat } from './domain.ts';

const MAX_CODE_BYTES = 1024 * 1024;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const INVALID_TOKEN_CODES = [40001, 40014, 42001];

export class WeChatHttp implements WeChat {
  private appId: string; private appSecret: string;
  private cached: { token: string; until: number } | null = null;
  private pending: Promise<string> | null = null;
  constructor(appId: string, appSecret: string) { this.appId = appId; this.appSecret = appSecret; }
  private async json(url: string, body?: object): Promise<Record<string, any>> {
    let response: Response;
    try { response = await fetch(url, { signal: AbortSignal.timeout(8000), ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) }); }
    catch { throw new ApiError(502, 'WECHAT_UNAVAILABLE', '微信服务暂时不可用，请稍后重试'); }
    if (!response.ok) throw new ApiError(502, 'WECHAT_UNAVAILABLE', '微信服务暂时不可用');
    try {
      const value: unknown = await response.json();
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid response');
      return value as Record<string, any>;
    } catch { throw new ApiError(502, 'WECHAT_UNAVAILABLE', '微信服务返回异常'); }
  }
  private async binary(url: string, body: object): Promise<{ response: Response; bytes: Buffer }> {
    let response: Response;
    try { response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000), redirect: 'error' }); }
    catch { throw new ApiError(502, 'WECHAT_UNAVAILABLE', '微信服务暂时不可用，请稍后重试'); }
    const invalidImage = () => new ApiError(502, 'WECHAT_QR_UNAVAILABLE', '微信小程序码暂时不可用，请稍后重试');
    if (Number(response.headers.get('content-length')) > MAX_CODE_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw invalidImage();
    }
    if (!response.body) return { response, bytes: Buffer.alloc(0) };
    const reader = response.body.getReader(), chunks: Buffer[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_CODE_BYTES) {
          await reader.cancel().catch(() => {});
          throw invalidImage();
        }
        chunks.push(Buffer.from(value));
      }
      return { response, bytes: Buffer.concat(chunks, size) };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(502, 'WECHAT_UNAVAILABLE', '微信服务返回异常');
    } finally { reader.releaseLock(); }
  }
  async login(code: string) {
    const url = new URL('https://api.weixin.qq.com/sns/jscode2session');
    url.search = new URLSearchParams({ appid: this.appId, secret: this.appSecret, js_code: code, grant_type: 'authorization_code' }).toString();
    const r = await this.json(url.href);
    if (r.errcode || typeof r.openid !== 'string' || !r.openid || r.openid.length > 128) throw new ApiError(401, 'WECHAT_LOGIN_FAILED', '微信登录失败，请重新登录');
    return { openid: r.openid };
  }
  private async accessToken() {
    if (this.cached && this.cached.until > Date.now()) return this.cached.token;
    if (this.pending) return this.pending;
    this.pending = (async () => {
      const r = await this.json('https://api.weixin.qq.com/cgi-bin/stable_token', { grant_type: 'client_credential', appid: this.appId, secret: this.appSecret, force_refresh: false });
      if (r.errcode || typeof r.access_token !== 'string' || !r.access_token || !Number.isFinite(r.expires_in) || r.expires_in < 60) throw new ApiError(503, 'WECHAT_CONFIGURATION', '微信接口凭据配置不可用');
      this.cached = { token: r.access_token, until: Date.now() + (r.expires_in - 60) * 1000 };
      return this.cached.token;
    })();
    try { return await this.pending; } finally { this.pending = null; }
  }
  private invalidateToken(token: string) {
    if (this.cached?.token === token) this.cached = null;
  }
  async adminLoginCode(scene: string, envVersion: 'release' | 'trial' | 'develop'): Promise<{ bytes: Buffer; contentType: 'image/png' | 'image/jpeg' }> {
    if (typeof scene !== 'string' || !/^[a-f0-9]{32}$/.test(scene) || !['release', 'trial', 'develop'].includes(envVersion)) throw new ApiError(422, 'INVALID_ADMIN_CODE', '管理员登录码参数不正确');
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken();
      const { response, bytes } = await this.binary('https://api.weixin.qq.com/wxa/getwxacodeunlimit?access_token=' + encodeURIComponent(token), {
        scene, page: 'pages/admin/login', check_path: envVersion === 'release', env_version: envVersion, width: 430, is_hyaline: false,
      });
      const png = bytes.length > PNG_MAGIC.length && bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
      const jpeg = bytes.length >= 5 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
      if (response.ok && (png || jpeg)) return { bytes, contentType: png ? 'image/png' : 'image/jpeg' };
      let errcode: number | undefined;
      try {
        const error: unknown = JSON.parse(bytes.subarray(0, 4096).toString('utf8'));
        if (error && typeof error === 'object' && 'errcode' in error && typeof error.errcode === 'number') errcode = error.errcode;
      } catch { /* Upstream text is deliberately never included in an error. */ }
      if (errcode !== undefined && INVALID_TOKEN_CODES.includes(errcode)) {
        this.invalidateToken(token);
        if (attempt === 0) continue;
        throw new ApiError(503, 'WECHAT_CONFIGURATION', '微信接口凭据暂时不可用，请稍后重试');
      }
      if (errcode === 41030) throw new ApiError(503, 'ADMIN_CODE_PAGE_NOT_READY', '管理员登录确认页尚未就绪，请检查小程序版本');
      if (errcode !== undefined && [40013, 40125, 48001, 48004].includes(errcode)) throw new ApiError(503, 'WECHAT_CONFIGURATION', '微信小程序码接口配置不可用');
      if (!response.ok) throw new ApiError(502, 'WECHAT_UNAVAILABLE', '微信服务暂时不可用，请稍后重试');
      throw new ApiError(502, 'WECHAT_QR_UNAVAILABLE', '微信小程序码暂时不可用，请稍后重试');
    }
    throw new ApiError(503, 'WECHAT_CONFIGURATION', '微信接口凭据暂时不可用，请稍后重试');
  }
  async phone(code: string) {
    const token = await this.accessToken();
    const r = await this.json('https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=' + encodeURIComponent(token), { code });
    if (INVALID_TOKEN_CODES.includes(r.errcode)) this.invalidateToken(token);
    const info = r.phone_info;
    if (r.errcode || !info || info.watermark?.appid !== this.appId || typeof info.purePhoneNumber !== 'string' || !/^\d{5,20}$/.test(info.purePhoneNumber)
      || !/^\d{1,4}$/.test(String(info.countryCode))) throw new ApiError(422, 'PHONE_AUTH_FAILED', '手机号授权失败，请重新点击微信授权按钮');
    return '+' + String(info.countryCode) + info.purePhoneNumber;
  }
}
