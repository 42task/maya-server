import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

export const repositories = Object.freeze({
  api: 'hkccr.ccs.tencentyun.com/gdgeek/maya-api',
  admin: 'hkccr.ccs.tencentyun.com/gdgeek/maya-admin',
});

export function sourceRevision(value = process.env.GITHUB_SHA) {
  if (!/^[a-f0-9]{40}$/.test(value || '')) throw new Error('Expected a complete source commit SHA');
  return value;
}

export function imageDigest(value) {
  if (!/^sha256:[a-f0-9]{64}$/.test(value || '')) throw new Error('Expected an immutable sha256 image digest');
  return value;
}

export function output(name, value) {
  if (!/^[a-z_]+$/.test(name) || /[\r\n]/.test(String(value))) throw new Error('Invalid workflow output');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

export function summary(value) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, value + '\n');
}

export function execute(binary, args, { input, env = process.env, allowFailure = false } = {}) {
  const result = spawnSync(binary, args, { input, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    if (allowFailure && !result.error) return result;
    // Commands never receive production secrets. Still avoid printing arbitrary
    // remote responses or a credential-bearing Git URL in an exception.
    throw new Error(`${binary} ${args[0] || ''} failed; check connectivity, credentials and permissions`);
  }
  return result;
}

export function sourceIsCurrent(sha = sourceRevision(), branch = process.env.GITHUB_REF_NAME, run = execute) {
  if (!['main', 'develop', 'publish'].includes(branch)) throw new Error('Image publication is limited to main, develop and publish');
  const ref = `refs/heads/${branch}`;
  const result = run('git', ['ls-remote', '--exit-code', 'origin', ref]).stdout.trim();
  const [head, actualRef] = result.split(/\s+/);
  return actualRef === ref && sourceRevision(head) === sha;
}

export function fail(error) {
  console.error(`::error::${error.message}`);
  process.exitCode = 1;
}
