import { ApiError, type WeChat } from './domain.ts';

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
    try { return await response.json() as Record<string, any>; } catch { throw new ApiError(502, 'WECHAT_UNAVAILABLE', '微信服务返回异常'); }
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
      if (r.errcode || typeof r.access_token !== 'string' || !Number.isFinite(r.expires_in) || r.expires_in < 60) throw new ApiError(503, 'WECHAT_CONFIGURATION', '微信手机号授权配置不可用');
      this.cached = { token: r.access_token, until: Date.now() + (r.expires_in - 60) * 1000 };
      return this.cached.token;
    })();
    try { return await this.pending; } finally { this.pending = null; }
  }
  async phone(code: string) {
    const token = await this.accessToken();
    const r = await this.json('https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=' + encodeURIComponent(token), { code });
    if ([40001, 40014, 42001].includes(r.errcode)) this.cached = null;
    const info = r.phone_info;
    if (r.errcode || !info || info.watermark?.appid !== this.appId || typeof info.purePhoneNumber !== 'string' || !/^\d{5,20}$/.test(info.purePhoneNumber)
      || !/^\d{1,4}$/.test(String(info.countryCode))) throw new ApiError(422, 'PHONE_AUTH_FAILED', '手机号授权失败，请重新点击微信授权按钮');
    return '+' + String(info.countryCode) + info.purePhoneNumber;
  }
}
