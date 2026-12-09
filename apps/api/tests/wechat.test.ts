import assert from 'node:assert/strict';
import test from 'node:test';
import { WeChatHttp } from '../src/wechat.ts';

const APP_ID = 'wx-expected-app';
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }
function errorCode(code: string) { return (error: any) => error?.code === code; }
const SCENE = '0123456789abcdef0123456789abcdef';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRq8AAAAASUVORK5CYII=', 'base64');
const JPEG = Buffer.from([255, 216, 255, 224, 0, 2, 255, 217]);
function image(bytes = PNG, contentType = 'application/octet-stream') { return new Response(bytes, { headers: { 'Content-Type': contentType } }); }

test('phone authorization rejects cross-AppID watermark even with a valid-looking phone', async t => {
  const calls: { url: string; body: any }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: any, options: any) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    return String(url).includes('stable_token') ? json({ access_token: 'test-access-token', expires_in: 7200 })
      : json({ errcode: 0, phone_info: { purePhoneNumber: '13800138000', countryCode: '86', watermark: { appid: 'wx-another-app' } } });
  });
  const wechat = new WeChatHttp(APP_ID, 'test-app-secret');
  await assert.rejects(wechat.phone('one-time-code'), errorCode('PHONE_AUTH_FAILED'));
  assert.equal(calls[0].body.appid, APP_ID); assert.deepEqual(calls[1].body, { code: 'one-time-code' });
});

test('phone authorization validates watermark, number and country; valid result normalizes international form', async t => {
  let info: any = { purePhoneNumber: '13800138000', countryCode: '86', watermark: { appid: APP_ID } };
  t.mock.method(globalThis, 'fetch', async (url: any) => String(url).includes('stable_token') ? json({ access_token: 'token', expires_in: 7200 }) : json({ errcode: 0, phone_info: info }));
  const wechat = new WeChatHttp(APP_ID, 'secret');
  assert.equal(await wechat.phone('valid'), '+8613800138000');
  for (const value of [{ ...info, watermark: undefined }, { ...info, purePhoneNumber: '+8613800138000' }, { ...info, countryCode: 'bad' }, { ...info, purePhoneNumber: '1' }]) {
    const previous = info; info = value; await assert.rejects(wechat.phone('code'), errorCode('PHONE_AUTH_FAILED')); info = previous;
  }
});

test('login sends configured AppID and exchanges code server-side without returning session_key', async t => {
  let requested: URL | null = null;
  t.mock.method(globalThis, 'fetch', async (url: any) => { requested = new URL(String(url)); return json({ openid: 'wx-user', session_key: 'never-forward-this' }); });
  const wechat = new WeChatHttp(APP_ID, 'private-test-secret');
  assert.deepEqual(await wechat.login('login-code'), { openid: 'wx-user' });
  assert.equal(requested!.searchParams.get('appid'), APP_ID); assert.equal(requested!.searchParams.get('js_code'), 'login-code');
});

test('WeChat network and API errors become sanitized failures', async t => {
  const failure = t.mock.method(globalThis, 'fetch', async () => { throw new Error('sensitive-internal-upstream-url'); });
  const wechat = new WeChatHttp(APP_ID, 'private-test-secret');
  await assert.rejects(wechat.login('code'), (error: any) => error.code === 'WECHAT_UNAVAILABLE' && !error.message.includes('sensitive'));
  failure.mock.mockImplementation(async () => json({ errcode: 40029, errmsg: 'internal upstream explanation' }));
  await assert.rejects(wechat.login('code'), errorCode('WECHAT_LOGIN_FAILED'));
});

test('concurrent phone requests share one access token request and invalid token clears cache', async t => {
  let tokenCalls = 0, stale = false;
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    if (String(url).includes('stable_token')) { tokenCalls++; await new Promise(resolve => setTimeout(resolve, 5)); return json({ access_token: 'test-token-' + tokenCalls, expires_in: 7200 }); }
    if (stale) return json({ errcode: 40001 });
    return json({ errcode: 0, phone_info: { purePhoneNumber: '13800138000', countryCode: 86, watermark: { appid: APP_ID } } });
  });
  const wechat = new WeChatHttp(APP_ID, 'private-test-secret');
  assert.deepEqual(await Promise.all([wechat.phone('a'), wechat.phone('b')]), ['+8613800138000', '+8613800138000']); assert.equal(tokenCalls, 1);
  stale = true; await assert.rejects(wechat.phone('c'), errorCode('PHONE_AUTH_FAILED'));
  stale = false; assert.equal(await wechat.phone('d'), '+8613800138000'); assert.equal(tokenCalls, 2);
});

test('admin code uses only the challenge scene and fixed page, derives image type from magic, and applies environment path checks', async t => {
  const calls: { url: URL; body: any }[] = [];
  const appSecret = 'private-server-app-secret';
  t.mock.method(globalThis, 'fetch', async (url: any, options: any) => {
    const request = { url: new URL(String(url)), body: JSON.parse(options.body) }; calls.push(request);
    if (request.url.pathname.endsWith('stable_token')) return json({ access_token: 'server-token', expires_in: 7200 });
    return request.body.env_version === 'trial' ? image(JPEG, 'image/png') : image(PNG, 'image/jpeg');
  });
  const wechat = new WeChatHttp(APP_ID, appSecret);
  for (const env of ['release', 'trial', 'develop'] as const) {
    const result = await wechat.adminLoginCode(SCENE, env);
    assert.equal(result.contentType, env === 'trial' ? 'image/jpeg' : 'image/png');
    assert.deepEqual(result.bytes, env === 'trial' ? JPEG : PNG);
  }
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[0].body, { grant_type: 'client_credential', appid: APP_ID, secret: appSecret, force_refresh: false });
  for (const [index, env] of ['release', 'trial', 'develop'].entries()) {
    const call = calls[index + 1];
    assert.equal(call.url.origin + call.url.pathname, 'https://api.weixin.qq.com/wxa/getwxacodeunlimit');
    assert.equal(call.url.searchParams.get('access_token'), 'server-token');
    assert.deepEqual(call.body, { scene: SCENE, page: 'pages/admin/login', check_path: env === 'release', env_version: env, width: 430, is_hyaline: false });
    assert.ok(!JSON.stringify(call.body).includes(appSecret));
    assert.ok(!JSON.stringify(call.body).includes('server-token'));
  }
});

test('admin code rejects malformed scenes and environments before contacting WeChat', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not fetch'); });
  const wechat = new WeChatHttp(APP_ID, 'secret');
  for (const scene of ['', 'a'.repeat(31), 'a'.repeat(33), 'A'.repeat(32), 'https://g.4mr.cn/', { toString: () => SCENE }]) {
    await assert.rejects(wechat.adminLoginCode(scene as string, 'release'), errorCode('INVALID_ADMIN_CODE'));
  }
  await assert.rejects(wechat.adminLoginCode(SCENE, 'preview' as any), errorCode('INVALID_ADMIN_CODE'));
  assert.equal(request.mock.callCount(), 0);
});

test('admin code and phone authorization share the cached and concurrent access token', async t => {
  let tokenCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    if (String(url).includes('stable_token')) { tokenCalls++; await new Promise(resolve => setTimeout(resolve, 5)); return json({ access_token: 'shared-token', expires_in: 7200 }); }
    if (String(url).includes('getwxacodeunlimit')) return image();
    return json({ phone_info: { purePhoneNumber: '13800138000', countryCode: 86, watermark: { appid: APP_ID } } });
  });
  const wechat = new WeChatHttp(APP_ID, 'secret');
  const [code, phone] = await Promise.all([wechat.adminLoginCode(SCENE, 'develop'), wechat.phone('phone-code')]);
  assert.equal(code.contentType, 'image/png'); assert.equal(phone, '+8613800138000');
  await wechat.adminLoginCode(SCENE, 'release'); assert.equal(tokenCalls, 1);
});

test('admin code maps missing page and configuration errors without exposing upstream details', async t => {
  let response: unknown = { errcode: 41030, errmsg: 'secret=private-server-secret access_token=private-token unpublished page detail' };
  t.mock.method(globalThis, 'fetch', async (url: any) => String(url).includes('stable_token') ? json({ access_token: 'private-token', expires_in: 7200 }) : json(response));
  const wechat = new WeChatHttp(APP_ID, 'private-server-secret');
  const safeError = (code: string, status: number) => (error: any) => error.code === code && error.status === status && !/private|access_token|unpublished/.test(error.message);
  await assert.rejects(wechat.adminLoginCode(SCENE, 'release'), safeError('ADMIN_CODE_PAGE_NOT_READY', 503));
  response = { errcode: 48001, errmsg: 'private configuration explanation' };
  await assert.rejects(wechat.adminLoginCode(SCENE, 'release'), safeError('WECHAT_CONFIGURATION', 503));
  response = { errcode: 45009, errmsg: 'private quota explanation' };
  await assert.rejects(wechat.adminLoginCode(SCENE, 'release'), safeError('WECHAT_QR_UNAVAILABLE', 502));
});

test('admin code refreshes an invalid access token once and retains the successful replacement', async t => {
  let tokenCalls = 0, codeCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    if (String(url).includes('stable_token')) return json({ access_token: 'token-' + ++tokenCalls, expires_in: 7200 });
    codeCalls++;
    if (new URL(String(url)).searchParams.get('access_token') === 'token-1') return json({ errcode: 42001, errmsg: 'private stale token' });
    return image();
  });
  const wechat = new WeChatHttp(APP_ID, 'secret');
  assert.equal((await wechat.adminLoginCode(SCENE, 'trial')).contentType, 'image/png');
  await wechat.adminLoginCode(SCENE, 'trial');
  assert.equal(tokenCalls, 2); assert.equal(codeCalls, 3);
});

test('admin code stops after two invalid token responses and clears the exhausted cached token', async t => {
  let tokenCalls = 0, codeCalls = 0, invalid = true;
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    if (String(url).includes('stable_token')) return json({ access_token: 'token-' + ++tokenCalls, expires_in: 7200 });
    codeCalls++; return invalid ? json({ errcode: 40014, errmsg: 'private stale token' }) : image();
  });
  const wechat = new WeChatHttp(APP_ID, 'secret');
  await assert.rejects(wechat.adminLoginCode(SCENE, 'develop'), errorCode('WECHAT_CONFIGURATION'));
  assert.equal(tokenCalls, 2); assert.equal(codeCalls, 2);
  invalid = false; await wechat.adminLoginCode(SCENE, 'develop');
  assert.equal(tokenCalls, 3); assert.equal(codeCalls, 3);
});

test('admin code rejects network, HTTP and malformed image responses with safe errors', async t => {
  let reply: () => Response = () => { throw new Error('private upstream token URL'); };
  t.mock.method(globalThis, 'fetch', async (url: any) => String(url).includes('stable_token') ? json({ access_token: 'token', expires_in: 7200 }) : reply());
  const wechat = new WeChatHttp(APP_ID, 'secret');
  await assert.rejects(wechat.adminLoginCode(SCENE, 'release'), (error: any) => error.code === 'WECHAT_UNAVAILABLE' && !error.message.includes('private'));
  reply = () => new Response(PNG, { status: 503 });
  await assert.rejects(wechat.adminLoginCode(SCENE, 'release'), errorCode('WECHAT_UNAVAILABLE'));
  for (const bytes of [Buffer.from('not an image'), PNG.subarray(0, 8), JPEG.subarray(0, -2), Buffer.alloc(0)]) {
    reply = () => image(bytes, 'image/png');
    await assert.rejects(wechat.adminLoginCode(SCENE, 'release'), errorCode('WECHAT_QR_UNAVAILABLE'));
  }
});

test('admin code enforces the one MiB bound before and during response streaming', async t => {
  let canceled = 0, declaredLength = true;
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    if (String(url).includes('stable_token')) return json({ access_token: 'token', expires_in: 7200 });
    return new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(600 * 1024)); },
      cancel() { canceled++; },
    }), { headers: declaredLength ? { 'Content-Length': String(1024 * 1024 + 1) } : {} });
  });
  const wechat = new WeChatHttp(APP_ID, 'secret');
  await assert.rejects(wechat.adminLoginCode(SCENE, 'release'), errorCode('WECHAT_QR_UNAVAILABLE'));
  assert.equal(canceled, 1);
  declaredLength = false;
  await assert.rejects(wechat.adminLoginCode(SCENE, 'release'), errorCode('WECHAT_QR_UNAVAILABLE'));
  assert.equal(canceled, 2);
});

test('access token configuration and malformed JSON replies fail safely for admin code', async t => {
  let reply: unknown = { errcode: 40125, errmsg: 'private-app-secret invalid' };
  t.mock.method(globalThis, 'fetch', async () => json(reply));
  const wechat = new WeChatHttp(APP_ID, 'private-app-secret');
  await assert.rejects(wechat.adminLoginCode(SCENE, 'release'), (error: any) => error.code === 'WECHAT_CONFIGURATION' && !error.message.includes('private'));
  reply = null;
  await assert.rejects(wechat.adminLoginCode(SCENE, 'release'), errorCode('WECHAT_UNAVAILABLE'));
});

test('text moderation uses the player OpenID, comment scene and normalized text with phone numbers redacted', async t => {
  const bodies: unknown[] = [];
  let tokenCalls = 0;
  const suggestions = ['pass', 'review', 'risky'];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const endpoint = new URL(url);
    if (endpoint.pathname.endsWith('stable_token')) {
      tokenCalls++;
      assert.equal(JSON.parse(String(options.body)).appid, APP_ID);
      return json({ access_token: 'server-token', expires_in: 7200 });
    }
    assert.equal(endpoint.origin + endpoint.pathname, 'https://api.weixin.qq.com/wxa/msg_sec_check');
    assert.equal(endpoint.searchParams.get('access_token'), 'server-token');
    assert.equal(options.method, 'POST');
    bodies.push(JSON.parse(String(options.body)));
    return json({ errcode: 0, result: { suggest: suggestions[bodies.length - 1] } });
  });
  const wechat = new WeChatHttp(APP_ID, 'secret');
  for (const suggestion of suggestions) {
    assert.equal(await wechat.checkText('  [nickname]Ａ鸭 \r\n [content]你好，＋８６ １３８-００１３-８０００  ', 'test-player-openid'), suggestion);
  }
  assert.equal(tokenCalls, 1);
  assert.deepEqual(bodies, suggestions.map(() => ({
    content: '[nickname]A鸭\n[content]你好,[phone]', openid: 'test-player-openid', version: 2, scene: 2,
  })));
});

test('concurrent text checks share one forced refresh for the same rejected token and reuse the replacement', async t => {
  const refreshes: boolean[] = [];
  const checkedTokens: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const endpoint = new URL(url);
    if (endpoint.pathname.endsWith('stable_token')) {
      const forced = JSON.parse(String(options.body)).force_refresh;
      refreshes.push(forced);
      if (forced) await new Promise(resolve => setTimeout(resolve, 5));
      return json({ access_token: forced ? 'fresh' : 'stale', expires_in: 7200 });
    }
    const token = endpoint.searchParams.get('access_token');
    checkedTokens.push(token);
    return token === 'stale' ? json({ errcode: 40001 }) : json({ errcode: 0, result: { suggest: 'pass' } });
  });
  const wechat = new WeChatHttp(APP_ID, 'secret');
  assert.deepEqual(await Promise.all([
    wechat.checkText('你好', 'first-openid'), wechat.checkText('谢谢', 'second-openid'),
  ]), ['pass', 'pass']);
  assert.equal(await wechat.checkText('再见', 'third-openid'), 'pass');
  assert.deepEqual(refreshes, [false, true]);
  assert.deepEqual(checkedTokens, ['stale', 'stale', 'fresh', 'fresh', 'fresh']);
});

test('text moderation rejects upstream errors and malformed decisions without exposing provider details', async t => {
  const safeError = (error: any) => error.status === 503 && error.code === 'CONTENT_MODERATION_UNAVAILABLE'
    && !/private|access_token|openid/.test(error.message);
  const refreshes: boolean[] = [];
  let reply = () => json({ errcode: 42001, errmsg: 'private token' });
  let checks = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (new URL(url).pathname.endsWith('stable_token')) {
      refreshes.push(JSON.parse(String(options.body)).force_refresh);
      return json({ access_token: `private-token-${refreshes.length}`, expires_in: 7200 });
    }
    checks++;
    return reply();
  });
  const wechat = new WeChatHttp(APP_ID, 'private-secret');
  await assert.rejects(wechat.checkText('你好', 'private-openid'), safeError);
  assert.deepEqual(refreshes, [false, true]);
  assert.equal(checks, 2);
  for (const response of [
    () => json({ errcode: 45009, errmsg: 'private response', result: { suggest: 'pass' } }),
    () => json({ errcode: 0, result: { suggest: 'private unknown value' } }),
    () => json({ errcode: 0, result: { suggest: true } }),
    () => json({ result: { suggest: 'pass' } }),
    () => json({ errcode: 0, result: { suggest: 'pass' } }, 503),
    () => new Response('private malformed JSON'),
    () => { throw new Error('private upstream request'); },
  ]) {
    reply = response;
    await assert.rejects(wechat.checkText('你好', 'private-openid'), safeError);
  }
  assert.deepEqual(refreshes, [false, true, false]);
  assert.equal(checks, 9);
});

test('text moderation does not reach WeChat without text and a valid OpenID', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not fetch'); });
  const wechat = new WeChatHttp(APP_ID, 'secret');
  for (const [text, openid] of [[' \r\n　', 'valid-openid'], ['有效内容', ''], ['有效内容', 'invalid openid']]) {
    await assert.rejects(wechat.checkText(text, openid), errorCode('CONTENT_MODERATION_UNAVAILABLE'));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('text moderation stops at its deadline while a shared token request is pending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const token = Promise.withResolvers<Response>();
  const fetch = t.mock.method(globalThis, 'fetch', async () => token.promise);
  const wechat = new WeChatHttp(APP_ID, 'secret');
  const moderation = wechat.checkText('你好', 'test-player-openid');
  t.mock.timers.tick(8000);
  await assert.rejects(moderation, errorCode('CONTENT_MODERATION_UNAVAILABLE'));
  token.resolve(json({ access_token: 'server-token', expires_in: 7200 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 1);
});
