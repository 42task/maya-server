import { setTimeout as delay } from 'node:timers/promises';
import { execute, fail, output, sourceIsCurrent, sourceRevision, summary } from './lib.mjs';
import { aliases } from './images.mjs';

function productionSource(env, run) {
  const sha = sourceRevision(env.GITHUB_SHA);
  if (env.GITHUB_REPOSITORY !== '42task/maya-server' || env.GITHUB_REF_NAME !== 'publish') throw new Error('Only maya-server publish may update production image aliases');
  if (run('git', ['rev-parse', 'HEAD']).stdout.trim() !== sha) throw new Error('The checkout does not match the source commit');
  return sha;
}

function skipped(sha, log) {
  output('deployment_status', 'skipped_stale');
  log('A newer publish commit is present; this older release will not update aliases or verify deployment.');
  summary(`### Maya production release skipped\n\nSource \`${sha}\` is no longer the publish branch head. This run did not update production image aliases or verify deployment.`);
}

export function currentProduction({ env = process.env, run = execute, log = console.log } = {}) {
  const sha = productionSource(env, run);
  const current = sourceIsCurrent(sha, 'publish', run);
  output('current', current);
  if (!current) skipped(sha, log);
  return current;
}

async function versionAt(url, request, timeoutMs) {
  try {
    const response = await request(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs), headers: { 'Cache-Control': 'no-cache' } });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}

export async function verifyDeployment(sha, { request = fetch, pause = delay, attempts = 96, intervalMs = 5000, timeoutMs = 480_000, now = Date.now, log = console.log } = {}) {
  sourceRevision(sha);
  const deadline = now() + timeoutMs;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const requestTimeout = Math.max(1, Math.min(10_000, Math.floor(remaining)));
    const [api, admin] = await Promise.all([
      versionAt('https://g.4mr.cn/health', request, requestTimeout),
      versionAt('https://g.4mr.cn/version.json', request, requestTimeout),
    ]);
    const apiReady = api?.ok === true && api?.gitCommit === sha;
    const adminReady = admin?.gitCommit === sha;
    if (apiReady && adminReady && now() <= deadline) return true;
    log(`Waiting for Watchtower and matching healthy revisions (${attempt}/${attempts}): API=${apiReady}, Admin=${adminReady}`);
    const wait = Math.min(intervalMs, deadline - now());
    if (attempt === attempts || wait <= 0) break;
    await pause(wait);
  }
  throw new Error('Maya deployment did not reach matching healthy API/Admin revisions within the verification window. Watchtower may still finish later; no rollback was attempted. Preserve the stack and data volumes for diagnosis.');
}

export async function redeploy({ env = process.env, run = execute, request = fetch, pause = delay, verification = {}, log = console.log } = {}) {
  const sha = productionSource(env, run);
  // The workflow reverifies both immutable digests/platforms/revisions first.
  // Recheck the branch immediately before publication in the production lock.
  if (!aliases(sha, { env, run, log })) {
    skipped(sha, log);
    return 'skipped_stale';
  }
  output('deployment_status', 'waiting_watchtower');
  try { await verifyDeployment(sha, { ...verification, request, pause, log }); }
  catch (error) {
    output('deployment_status', 'unverified');
    summary(`### Maya production deployment unverified\n\nThe verified TCR publish aliases were updated for source \`${sha}\`, but both HTTPS endpoints did not report matching healthy revisions within the verification window. Watchtower may still finish later. No rollback was attempted; retain the stack and data volumes for diagnosis.`);
    throw error;
  }
  output('deployment_status', 'verified');
  summary(`### Maya production deployment verified\n\nSource: \`${sha}\`\n\nBoth verified images were published to Tencent Hong Kong TCR. The existing Watchtower pulls the publish tags. HTTPS health reports ok=true at this API revision, and the Admin version endpoint reports the same revision. The CI does not clone a deployment repository on the server, call Portainer, or delete database/cache volumes.`);
  log(`Verified healthy API and Admin at source ${sha}.`);
  return 'verified';
}

if (import.meta.main) {
  if (process.argv[2] === 'current') {
    try { currentProduction(); } catch (error) { fail(error); }
  } else if (process.argv[2] === undefined) redeploy().catch(fail);
  else fail(new Error('Expected redeploy.mjs or redeploy.mjs current'));
}
