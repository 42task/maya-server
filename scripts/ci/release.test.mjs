import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderRelease, promote } from './promote.mjs';
import { registryDigest } from './images.mjs';
import { validateWebhook, verifyDeployment, redeploy } from './redeploy.mjs';

// Test fixtures must not publish fake deployment summaries or step outputs in
// the verify job that executes this file.
delete process.env.GITHUB_OUTPUT;
delete process.env.GITHUB_STEP_SUMMARY;

const sha = 'a'.repeat(40), apiDigest = 'sha256:' + 'b'.repeat(64), adminDigest = 'sha256:' + 'c'.repeat(64);
const fixture = `name: maya
services:
  admin:
    image: admin:placeholder
    pull_policy: always
    networks: [app, proxy]
  api:
    image: api:placeholder
    pull_policy: always
    environment:
      ADMIN_PASSWORD: \${ADMIN_PASSWORD:?set in Portainer}
    networks: [app, database]
  mysql:
    image: mysql:8.4
    volumes: [mysql_data:/var/lib/mysql]
volumes:
  mysql_data:
networks:
  app:
  database:
    internal: true
  proxy:
    external: true
    name: proxy
`;

test('one release replaces exactly the image pair and preserves configuration and secret placeholders', () => {
  const result = renderRelease(fixture, { sha, apiDigest, adminDigest, publishedAt: '2026-12-08T00:00:00.000Z' });
  const sourceLines = fixture.split('\n'), outputLines = result.compose.split('\n');
  assert.equal(sourceLines.length, outputLines.length);
  const changed = sourceLines.flatMap((line, index) => line === outputLines[index] ? [] : [index]);
  assert.equal(changed.length, 2);
  assert.ok(changed.every(index => /^    image:/.test(sourceLines[index])));
  assert.ok(result.compose.includes('@' + apiDigest));
  assert.ok(result.compose.includes('@' + adminDigest));
  assert.ok(result.compose.includes('${ADMIN_PASSWORD:?set in Portainer}'));
  const metadata = JSON.parse(result.release);
  assert.equal(metadata.source.commit, sha);
  assert.equal(Object.keys(metadata.images).length, 2);
  assert.ok(!result.release.includes('ADMIN_PASSWORD'));
});

test('release rejects mutable digests, duplicate/missing services, wrong projects and local-only pull policy', () => {
  for (const [source, options] of [
    [fixture, { apiDigest: 'latest' }],
    [fixture, { sha: 'short' }],
    [fixture.replace('name: maya', 'name: rental'), {}],
    [fixture.replace('    image: api:placeholder\n', ''), {}],
    [fixture.replace('    image: api:placeholder', '    image: api:placeholder\n    image: duplicate'), {}],
    [fixture.replaceAll('pull_policy: always', 'pull_policy: never'), {}],
  ]) assert.throws(() => renderRelease(source, { sha, apiDigest, adminDigest, ...options }));
});

test('a stale source never pushes the production branch', () => {
  const commands = [];
  const run = (binary, args) => {
    commands.push(args);
    if (args[0] === 'rev-parse') return { stdout: sha };
    if (args[0] === 'ls-remote') return { stdout: 'd'.repeat(40) + '\trefs/heads/publish\n' };
    throw new Error('A stale release must not perform other Git operations');
  };
  assert.equal(promote({ run, template: fixture, env: { GITHUB_SHA: sha, GITHUB_REPOSITORY: '42task/maya-server', GITHUB_REF_NAME: 'publish', API_DIGEST: apiDigest, ADMIN_DIGEST: adminDigest } }), false);
  assert.equal(commands.some(args => args[0] === 'push'), false);
});

test('promotion contains only the release pair, preserves history and uses a normal fast-forward push', () => {
  const commands = [], objectIds = ['d', 'e', 'f', '1'].map(value => value.repeat(40));
  let object = 0, headChecks = 0, treeInput;
  const parent = '2'.repeat(40);
  const run = (binary, args, options = {}) => {
    commands.push(args);
    if (args[0] === 'rev-parse') return { stdout: args[1] === 'HEAD' ? sha : parent };
    if (args[0] === 'ls-remote') {
      if (args.at(-1) === 'refs/heads/publish') { headChecks++; return { stdout: sha + '\trefs/heads/publish\n' }; }
      return { stdout: parent + '\trefs/heads/deploy\n' };
    }
    if (args[0] === 'mktree') treeInput = options.input;
    if (['hash-object', 'mktree', 'commit-tree'].includes(args[0])) return { stdout: objectIds[object++] };
    if (['fetch', 'push'].includes(args[0])) return { stdout: '' };
    throw new Error('Unexpected Git operation');
  };
  assert.equal(promote({ run, template: fixture, env: { GITHUB_SHA: sha, GITHUB_REPOSITORY: '42task/maya-server', GITHUB_REF_NAME: 'publish', API_DIGEST: apiDigest, ADMIN_DIGEST: adminDigest } }), true);
  assert.equal(headChecks, 2);
  assert.deepEqual(treeInput.trim().split('\n').map(line => line.split('\t')[1]), ['compose.yml', 'release.json']);
  assert.deepEqual(commands.find(args => args[0] === 'commit-tree').slice(-2), ['-p', parent]);
  assert.deepEqual(commands.find(args => args[0] === 'push'), ['push', 'origin', objectIds[3] + ':refs/heads/deploy']);
  assert.equal(commands.flat().some(arg => /--force|--delete|^down$/.test(arg)), false);
});

test('a publish head change during manifest preparation prevents the push', () => {
  let checks = 0, pushed = false;
  const run = (binary, args) => {
    if (args[0] === 'rev-parse') return { stdout: sha };
    if (args[0] === 'ls-remote') {
      if (args.at(-1) === 'refs/heads/deploy') return { stdout: '' };
      return { stdout: (++checks === 1 ? sha : 'd'.repeat(40)) + '\trefs/heads/publish\n' };
    }
    if (['hash-object', 'mktree', 'commit-tree'].includes(args[0])) return { stdout: 'e'.repeat(40) };
    if (args[0] === 'push') pushed = true;
    throw new Error('Unexpected Git operation');
  };
  assert.equal(promote({ run, template: fixture, env: { GITHUB_SHA: sha, GITHUB_REPOSITORY: '42task/maya-server', GITHUB_REF_NAME: 'publish', API_DIGEST: apiDigest, ADMIN_DIGEST: adminDigest } }), false);
  assert.equal(pushed, false);
});

test('registry lookup only treats an explicit absent manifest as missing, not authentication or network failure', () => {
  const runWith = (status, stderr = '', stdout = '') => () => ({ status, stderr, stdout });
  assert.equal(registryDigest('image:sha', { allowMissing: true, run: runWith(1, 'manifest unknown') }), null);
  for (const message of ['unauthorized: repository not found', 'access denied', 'TLS handshake timeout'])
    assert.throws(() => registryDigest('image:sha', { allowMissing: true, run: runWith(1, message) }));
  assert.equal(registryDigest('image:sha', { run: runWith(0, '', apiDigest + '\n') }), apiDigest);
});

test('health verification rejects mixed versions and waits for the matching healthy pair', async () => {
  let attempt = 0, pauses = 0;
  const request = async url => {
    if (url.endsWith('/health')) {
      attempt++;
      return Response.json({ ok: true, gitCommit: sha });
    }
    return Response.json({ gitCommit: attempt < 2 ? 'd'.repeat(40) : sha });
  };
  assert.equal(await verifyDeployment(sha, { request, pause: async () => { pauses++; }, attempts: 2, log() {} }), true);
  assert.equal(pauses, 1);
  await assert.rejects(verifyDeployment(sha, { request: async () => Response.json({ ok: false, gitCommit: sha }), attempts: 1, log() {} }), /did not reach matching healthy/);
});

test('deployment accepts only a dedicated HTTPS stack webhook on the authorized host', () => {
  const id = '12345678-1234-1234-1234-123456789abc';
  assert.equal(validateWebhook(`https://port.f.01xr.com/api/stacks/webhooks/${id}`).hostname, 'port.f.01xr.com');
  for (const url of [
    `http://port.f.01xr.com/api/stacks/webhooks/${id}`,
    `https://evil.example/api/stacks/webhooks/${id}`,
    `https://port.f.01xr.com/api/stacks/27`,
    `https://port.f.01xr.com/api/stacks/webhooks/${id}?tag=latest`,
  ]) assert.throws(() => validateWebhook(url));
});

test('initial setup without a webhook makes no network request and does not report a verified deployment', async () => {
  const status = await redeploy({ env: { GITHUB_SHA: sha }, request() { throw new Error('No network is authorized before webhook setup'); } });
  assert.equal(status, 'pending_initial_setup');
});
