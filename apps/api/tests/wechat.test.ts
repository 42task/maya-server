import assert from 'node:assert/strict';
import test from 'node:test';
import { WeChatHttp } from '../src/wechat.ts';

const APP_ID = 'wx-expected-app';
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }
function errorCode(code: string) { return (error: any) => error?.code === code; }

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
