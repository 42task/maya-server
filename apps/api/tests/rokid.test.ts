import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../src/domain.ts';
import { RokidHttp } from '../src/rokid.ts';

test('Rokid verifier uses the fixed provider contract and accepts only explicit boolean success', async () => {
  const replies = [
    { code: 1, data: { checkResult: true } },
    { code: 1, data: { checkResult: false } },
    { code: 2, data: { checkResult: true } },
  ];
  const provider = new RokidHttp('fixture-secret', async (url, init) => {
    assert.equal(url, 'https://rcs.rokid.com/metis/openApi/v1/checkAccountCode');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init.headers).get('Content-Type'), 'application/json');
    assert.deepEqual(JSON.parse(init.body as string), { accountId: 'fixture-account', code: 'fixture-code', developerSk: 'fixture-secret' });
    assert.ok(init.signal instanceof AbortSignal);
    return Response.json(replies.shift());
  });
  for (const expected of [true, false, false]) assert.equal(await provider.verify('fixture-account', 'fixture-code'), expected);
});

test('Rokid verifier returns a generic error for unavailable or malformed provider responses', async () => {
  const failure = (error: unknown) => error instanceof ApiError && error.status === 502 && error.code === 'ROKID_UNAVAILABLE' && !error.message.includes('fixture');
  for (const reply of [new Response('fixture-upstream-detail', { status: 500 }), new Response('fixture-not-json'),
    Response.json({ code: 1, data: { checkResult: 'true' } }), Response.json({ code: '1', data: { checkResult: true } })]) {
    const provider = new RokidHttp('fixture-secret', async () => reply);
    await assert.rejects(provider.verify('fixture-account', 'fixture-code'), failure);
  }
  const offline = new RokidHttp('fixture-secret', async () => { throw new Error('fixture-network-detail'); });
  await assert.rejects(offline.verify('fixture-account', 'fixture-code'), failure);
});
