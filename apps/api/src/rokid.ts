import { ApiError, type RokidVerifier } from './domain.ts';

const CHECK_URL = 'https://rcs.rokid.com/metis/openApi/v1/checkAccountCode';

export class RokidHttp implements RokidVerifier {
  private readonly developerSk: string;
  private readonly fetcher: typeof fetch;

  constructor(developerSk: string, fetcher: typeof fetch = globalThis.fetch) {
    this.developerSk = developerSk;
    this.fetcher = fetcher;
  }

  async verify(accountId: string, accountCode: string): Promise<boolean> {
    try {
      const response = await this.fetcher(CHECK_URL, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId, code: accountCode, developerSk: this.developerSk }),
        signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) throw new Error('Rokid request failed');
      const result = await response.json() as { code?: unknown; data?: { checkResult?: unknown } } | null;
      if (typeof result?.code !== 'number' || (result.code === 1 && typeof result.data?.checkResult !== 'boolean')) {
        throw new Error('Invalid Rokid response');
      }
      return result.code === 1 && result.data?.checkResult === true;
    } catch {
      // Do not surface provider payloads or credentials when verification fails.
      throw new ApiError(502, 'ROKID_UNAVAILABLE', '乐奇账号验证服务暂时不可用，请稍后重试');
    }
  }
}
