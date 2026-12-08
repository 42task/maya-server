import { setTimeout as delay } from 'node:timers/promises';
import { fail, output, sourceRevision, summary } from './lib.mjs';

export function validateWebhook(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('The Maya stack webhook must be a valid HTTPS URL'); }
  if (url.protocol !== 'https:' || url.hostname !== 'port.f.01xr.com' || (url.port && url.port !== '443') || url.username || url.password || url.search || url.hash ||
    !/^\/api\/stacks\/webhooks\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(url.pathname))
    throw new Error('Expected the dedicated Maya stack webhook on the authorized Portainer host');
  return url;
}

async function versionAt(url, request) {
  try {
    const response = await request(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000), headers: { 'Cache-Control': 'no-cache' } });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}

export async function verifyDeployment(sha, { request = fetch, pause = delay, attempts = 60, intervalMs = 5000, timeoutMs = 300_000, now = Date.now, log = console.log } = {}) {
  sourceRevision(sha);
  const deadline = now() + timeoutMs;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const [api, admin] = await Promise.all([
      versionAt('https://g.4mr.cn/health', request),
      versionAt('https://g.4mr.cn/version.json', request),
    ]);
    const apiReady = api?.ok === true && api?.gitCommit === sha;
    const adminReady = admin?.gitCommit === sha;
    if (apiReady && adminReady) return true;
    log(`Waiting for matching healthy revisions (${attempt}/${attempts}): API=${apiReady}, Admin=${adminReady}`);
    if (now() >= deadline) break;
    if (attempt < attempts) await pause(intervalMs);
  }
  throw new Error('Maya deployment did not reach matching healthy API/Admin revisions; preserve the stack and data volumes for diagnosis');
}

export async function redeploy({ env = process.env, request = fetch, pause = delay } = {}) {
  const sha = sourceRevision(env.GITHUB_SHA);
  if (!env.PORTAINER_MAYA_WEBHOOK) {
    output('deployment_status', 'pending_initial_setup');
    console.log('Images and deployment manifest are published. Initial Portainer Git-stack/webhook setup is pending; no deployment was requested or verified.');
    summary(`### Maya initial Portainer configuration pending\n\nSource \`${sha}\` and its deployment manifest are published. Configure the private deploy branch as the Maya Git stack, then save its dedicated URL as PORTAINER_MAYA_WEBHOOK. No stack deployment was requested or verified by this run.`);
    return 'pending_initial_setup';
  }
  const url = validateWebhook(env.PORTAINER_MAYA_WEBHOOK);
  let response;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { response = await request(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120_000) }); }
    catch { throw new Error('Maya stack webhook request failed; the secret URL and response are omitted'); }
    if (response.status !== 409 || attempt === 3) break;
    console.log('The Maya stack is already deploying; retrying its dedicated webhook.');
    await pause(5000);
  }
  if (!response.ok) throw new Error(`Maya stack webhook returned HTTP ${response.status}; keep existing containers and volumes intact`);
  await verifyDeployment(sha, { request, pause });
  output('deployment_status', 'verified');
  summary(`### Maya production deployment verified\n\nSource: \`${sha}\`\n\nHTTPS health reports ok=true at this API revision, and the Admin version endpoint reports the same revision. No database or cache volume deletion is part of this workflow.`);
  console.log(`Verified healthy API and Admin at source ${sha}.`);
  return 'verified';
}

if (import.meta.main) redeploy().catch(fail);
