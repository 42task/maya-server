import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { aliases, registryDigest } from './images.mjs';
import { repositories } from './lib.mjs';
import { currentProduction, verifyDeployment, redeploy } from './redeploy.mjs';

// Test fixtures must not publish fake deployment summaries or step outputs in
// the verify job that executes this file.
delete process.env.GITHUB_OUTPUT;
delete process.env.GITHUB_STEP_SUMMARY;

const sha = 'a'.repeat(40), apiDigest = 'sha256:' + 'b'.repeat(64), adminDigest = 'sha256:' + 'c'.repeat(64);
const env = { GITHUB_SHA: sha, GITHUB_REPOSITORY: '42task/maya-server', GITHUB_REF_NAME: 'publish', API_DIGEST: apiDigest, ADMIN_DIGEST: adminDigest };
const quiet = () => {};

function commandFixture({ head = sha, checkout = sha, failTag, mismatchedTag } = {}) {
  const calls = [], published = new Map();
  const run = (binary, args) => {
    calls.push({ binary, args: [...args] });
    if (binary === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') return { status: 0, stdout: checkout };
    if (binary === 'git' && args[0] === 'ls-remote') {
      const current = typeof head === 'function' ? head() : head;
      return { status: 0, stdout: current + '\t' + args.at(-1) + '\n' };
    }
    if (binary === 'docker' && args.slice(0, 3).join(' ') === 'buildx imagetools create') {
      const tag = args[args.indexOf('--tag') + 1];
      if (tag === failTag) throw new Error('Simulated alias publication failure');
      published.set(tag, args.at(-1).split('@')[1]);
      return { status: 0, stdout: '' };
    }
    if (binary === 'docker' && args.slice(0, 3).join(' ') === 'buildx imagetools inspect') {
      const digest = args[3] === mismatchedTag ? 'sha256:' + 'd'.repeat(64) : published.get(args[3]);
      assert.ok(digest, 'only a tag published by this fixture may be inspected');
      return { status: 0, stdout: digest + '\n' };
    }
    throw new Error('Unexpected command in release fixture: ' + binary + ' ' + args[0]);
  };
  return { run, calls, published, writes: () => calls.filter(call => call.binary === 'docker' && call.args[2] === 'create') };
}

test('registry lookup only treats an explicit absent manifest as missing, not authentication or network failure', () => {
  const runWith = (status, stderr = '', stdout = '') => () => ({ status, stderr, stdout });
  assert.equal(registryDigest('image:sha', { allowMissing: true, run: runWith(1, 'manifest unknown') }), null);
  for (const message of ['unauthorized: repository not found', 'access denied', 'TLS handshake timeout'])
    assert.throws(() => registryDigest('image:sha', { allowMissing: true, run: runWith(1, message) }));
  assert.equal(registryDigest('image:sha', { run: runWith(0, '', apiDigest + '\n') }), apiDigest);
});

test('production preflight accepts only the expected repository, branch and exact source checkout', () => {
  for (const changed of [{ GITHUB_REPOSITORY: 'other/maya-server' }, { GITHUB_REF_NAME: 'develop' }, { GITHUB_SHA: 'short' }])
    assert.throws(() => currentProduction({ env: { ...env, ...changed }, run() { throw new Error('No command allowed'); }, log: quiet }));
  const wrongCheckout = commandFixture({ checkout: 'd'.repeat(40) });
  assert.throws(() => currentProduction({ env, run: wrongCheckout.run, log: quiet }), /checkout/);
  assert.equal(wrongCheckout.writes().length, 0);
  assert.equal(currentProduction({ env, run: commandFixture().run, log: quiet }), true);
});

test('a stale publish source changes no aliases and performs no health request', async () => {
  const commands = commandFixture({ head: 'd'.repeat(40) });
  assert.equal(currentProduction({ env, run: commands.run, log: quiet }), false);
  assert.equal(await redeploy({ env, run: commands.run, log: quiet, request() { assert.fail('A stale release must not verify deployment'); } }), 'skipped_stale');
  assert.equal(commands.writes().length, 0);
  assert.ok(commands.calls.every(call => call.binary === 'git' && ['rev-parse', 'ls-remote'].includes(call.args[0])));
});

test('a publish head change after preflight is rechecked before either production alias changes', async () => {
  let checks = 0;
  const commands = commandFixture({ head: () => ++checks === 1 ? sha : 'd'.repeat(40) });
  assert.equal(currentProduction({ env, run: commands.run, log: quiet }), true);
  assert.equal(await redeploy({ env, run: commands.run, log: quiet, request() { assert.fail('No health request for an obsolete source'); } }), 'skipped_stale');
  assert.equal(checks, 2);
  assert.equal(commands.writes().length, 0);
});

test('both immutable digests must be valid before publishing either production image alias', async () => {
  const commands = commandFixture();
  await assert.rejects(redeploy({ env: { ...env, ADMIN_DIGEST: 'latest' }, run: commands.run, log: quiet,
    request() { assert.fail('Invalid images must not reach health verification'); } }), /immutable sha256/);
  assert.equal(commands.writes().length, 0);
});

test('an alias publication failure or digest mismatch prevents health verification', async t => {
  for (const failure of ['publish', 'digest']) await t.test(failure, async () => {
    const tag = repositories.admin + ':publish';
    const commands = commandFixture(failure === 'publish' ? { failTag: tag } : { mismatchedTag: tag });
    let healthRequests = 0;
    await assert.rejects(redeploy({ env, run: commands.run, log: quiet, request() { healthRequests++; assert.fail('Aliases are incomplete'); } }), /publication failure|does not match/);
    assert.equal(healthRequests, 0);
    assert.ok(commands.writes().length > 0);
    assert.equal(commands.calls.some(call => call.binary === 'git' && call.args[0] === 'push'), false);
  });
});

test('main and develop aliases remain independent of production tags', () => {
  for (const branch of ['main', 'develop']) {
    const commands = commandFixture();
    assert.equal(aliases(sha, { env: { ...env, GITHUB_REF_NAME: branch }, run: commands.run, log: quiet }), true);
    assert.deepEqual([...commands.published.keys()], Object.values(repositories).map(repository => repository + ':' + branch));
  }
});

test('a verified release publishes both TCR digest pairs, then only reads the two public HTTPS endpoints', async () => {
  const commands = commandFixture(), urls = [];
  let attempt = 0, pauses = 0;
  const request = async (url, options) => {
    assert.equal(commands.published.size, 4, 'both publish/latest aliases must be verified before health checks');
    assert.equal(options.method, undefined, 'verification makes GET requests only');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    urls.push(url);
    if (url.endsWith('/health')) { attempt++; return Response.json({ ok: true, gitCommit: sha }); }
    return Response.json({ gitCommit: attempt < 2 ? 'd'.repeat(40) : sha });
  };
  assert.equal(await redeploy({ env, run: commands.run, request, pause: async () => { pauses++; }, verification: { attempts: 2 }, log: quiet }), 'verified');
  assert.equal(pauses, 1);
  assert.deepEqual([...new Set(urls)], ['https://g.4mr.cn/health', 'https://g.4mr.cn/version.json']);
  for (const [service, repository] of Object.entries(repositories)) {
    const digest = service === 'api' ? apiDigest : adminDigest;
    for (const tag of ['publish', 'latest']) assert.equal(commands.published.get(repository + ':' + tag), digest);
  }
  for (const write of commands.writes()) {
    assert.ok(write.args.includes('--prefer-index=false'));
    assert.match(write.args.at(-1), /@sha256:[a-f0-9]{64}$/);
  }
});

test('health verification rejects mixed versions until both matching revisions are healthy in the same round', async () => {
  let round = -1, pauses = 0;
  const versions = [
    [{ ok: true, gitCommit: sha }, { gitCommit: 'd'.repeat(40) }],
    [{ ok: false, gitCommit: sha }, { gitCommit: sha }],
    [{ ok: true, gitCommit: sha }, { gitCommit: sha }],
  ];
  const request = async url => url.endsWith('/health') ? Response.json(versions[++round][0]) : Response.json(versions[round][1]);
  assert.equal(await verifyDeployment(sha, { request, pause: async () => { pauses++; }, attempts: 3, log: quiet }), true);
  assert.equal(pauses, 2);
});

test('health network, JSON and non-success responses are retried without accepting a mixed deployment', async () => {
  let round = -1;
  const request = async url => {
    if (url.endsWith('/health')) {
      round++;
      if (round === 0) throw new Error('Network failed');
      if (round === 1) return new Response('unhealthy', { status: 503 });
      return Response.json({ ok: true, gitCommit: sha });
    }
    return round === 2 ? new Response('invalid json') : Response.json({ gitCommit: sha });
  };
  assert.equal(await verifyDeployment(sha, { request, pause: async () => {}, attempts: 4, log: quiet }), true);
  assert.equal(round, 3);
});

test('the eight-minute verification budget covers multiple 180-second scans and never reports rollback or success on timeout', async () => {
  let time = 0, requests = 0;
  const waits = [], commands = commandFixture();
  await assert.rejects(redeploy({ env, run: commands.run, log: quiet,
    request: async () => { requests++; return Response.json({ ok: false, gitCommit: 'd'.repeat(40) }); },
    pause: async milliseconds => { waits.push(milliseconds); time += milliseconds; },
    verification: { now: () => time, intervalMs: 180000 },
  }), /did not reach matching healthy.*no rollback was attempted/);
  assert.equal(time, 480000);
  assert.deepEqual(waits, [180000, 180000, 120000]);
  assert.equal(requests, 6);
  assert.equal(commands.writes().length, 4, 'timeout neither republishes nor rolls back aliases');
  assert.ok(commands.calls.every(call => call.binary === 'docker' || ['rev-parse', 'ls-remote'].includes(call.args[0])));
});

test('workflow keeps production aliases inside the read-only deployment lock after source preflight and immutable image verification', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const images = workflow.split('\n  images:\n')[1].split('\n  deploy:\n')[0];
  const deploy = workflow.split('\n  deploy:\n')[1];
  assert.match(images, /name: Update non-production branch aliases\n\s+if: github.ref != 'refs\/heads\/publish'/);
  assert.match(deploy, /permissions:\n\s+contents: read/);
  assert.match(deploy, /group: maya-production\n\s+cancel-in-progress: false/);
  assert.match(deploy, /timeout-minutes: 15/);
  const preflight = deploy.indexOf('run: node scripts/ci/redeploy.mjs current');
  const login = deploy.indexOf('uses: docker/login-action');
  const verify = deploy.indexOf('run: node scripts/ci/images.mjs verify');
  const release = deploy.lastIndexOf('run: node scripts/ci/redeploy.mjs');
  assert.ok(preflight < login && login < verify && verify < release);
  assert.equal((deploy.match(/if: steps.release.outputs.current == 'true'/g) || []).length, 4);
  assert.doesNotMatch(workflow, /PORTAINER|promote\.mjs|contents: write|refs\/heads\/deploy/);
});
