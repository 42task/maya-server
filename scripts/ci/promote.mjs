import { readFileSync } from 'node:fs';
import { execute, fail, imageDigest, output, repositories, sourceIsCurrent, sourceRevision, summary } from './lib.mjs';

export function renderRelease(template, { sha, apiDigest, adminDigest, publishedAt = new Date().toISOString(), runUrl = '' }) {
  sourceRevision(sha);
  imageDigest(apiDigest);
  imageDigest(adminDigest);
  if (!/^name:\s*maya\s*$/m.test(template)) throw new Error('The deployment project must remain maya');
  const references = { api: `${repositories.api}@${apiDigest}`, admin: `${repositories.admin}@${adminDigest}` };
  const replaced = { api: 0, admin: 0 };
  let inServices = false, service = null;
  const compose = template.split('\n').map(line => {
    if (/^services:\s*$/.test(line)) { inServices = true; service = null; return line; }
    if (/^[^\s#]/.test(line)) { inServices = false; service = null; }
    if (inServices) {
      const match = /^  ([a-z0-9_-]+):\s*$/.exec(line);
      if (match) service = match[1];
      if (Object.hasOwn(references, service) && /^    pull_policy:\s*["']?never["']?\s*(?:#.*)?$/.test(line))
        throw new Error('The production API/Admin template cannot use pull_policy: never');
      if (Object.hasOwn(references, service) && /^    image:/.test(line)) {
        replaced[service]++;
        return `    image: ${references[service]}`;
      }
    }
    return line;
  }).join('\n');
  if (replaced.api !== 1 || replaced.admin !== 1) throw new Error('Expected exactly one API image and one Admin image in the production template');
  const release = {
    schema: 1,
    source: { repository: '42task/maya-server', branch: 'publish', commit: sha },
    images: references,
    publishedAt,
    runUrl,
  };
  return { compose, release: JSON.stringify(release, null, 2) + '\n' };
}

export function promote({ run = execute, env = process.env, template = readFileSync('deploy/compose.portainer.yml', 'utf8') } = {}) {
  const sha = sourceRevision(env.GITHUB_SHA);
  if (env.GITHUB_REPOSITORY !== '42task/maya-server' || env.GITHUB_REF_NAME !== 'publish') throw new Error('Only maya-server publish may promote production');
  if (run('git', ['rev-parse', 'HEAD']).stdout.trim() !== sha) throw new Error('The checkout does not match the source commit');
  const stale = () => {
    output('promoted', false);
    console.log('A newer publish commit is present; this older release will not be promoted.');
    summary(`### Maya production promotion skipped\n\nSource \`${sha}\` is no longer the publish branch head. The existing deploy branch and running stack were left intact.`);
    return false;
  };
  if (!sourceIsCurrent(sha, 'publish', run)) return stale();
  const { compose, release } = renderRelease(template, {
    sha, apiDigest: env.API_DIGEST, adminDigest: env.ADMIN_DIGEST,
    runUrl: `https://github.com/42task/maya-server/actions/runs/${env.GITHUB_RUN_ID || ''}`,
  });
  const remoteRef = 'refs/heads/deploy';
  const remote = run('git', ['ls-remote', 'origin', remoteRef]).stdout.trim();
  let parent = null;
  if (remote) {
    const [remoteHead, actualRef] = remote.split(/\s+/);
    sourceRevision(remoteHead);
    if (actualRef !== remoteRef) throw new Error('Unexpected deployment reference');
    run('git', ['fetch', '--no-tags', 'origin', remoteRef]);
    parent = sourceRevision(run('git', ['rev-parse', 'FETCH_HEAD']).stdout.trim());
  }
  // Build a two-file Git tree directly. No source directory, .env, private
  // configuration or local artifact can accidentally enter the deploy branch.
  const composeBlob = sourceRevision(run('git', ['hash-object', '-w', '--stdin'], { input: compose }).stdout.trim());
  const releaseBlob = sourceRevision(run('git', ['hash-object', '-w', '--stdin'], { input: release }).stdout.trim());
  const tree = sourceRevision(run('git', ['mktree'], { input: `100644 blob ${composeBlob}\tcompose.yml\n100644 blob ${releaseBlob}\trelease.json\n` }).stdout.trim());
  const commitArgs = ['commit-tree', tree, ...(parent ? ['-p', parent] : [])];
  const commitEnv = {
    ...env,
    GIT_AUTHOR_NAME: 'github-actions[bot]', GIT_COMMITTER_NAME: 'github-actions[bot]',
    GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
    GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
  };
  const commit = sourceRevision(run('git', commitArgs, { input: `Deploy Maya ${sha}\n`, env: commitEnv }).stdout.trim());
  // Check again immediately before the only remote mutation. A concurrent edit
  // to deploy also makes this ordinary fast-forward push fail safely.
  if (!sourceIsCurrent(sha, 'publish', run)) return stale();
  run('git', ['push', 'origin', `${commit}:${remoteRef}`]);
  output('promoted', true);
  output('deploy_commit', commit);
  summary(`### Maya deployment manifest published\n\nSource: \`${sha}\`\n\nDeploy commit: \`${commit}\`\n\nThe deploy branch contains only compose.yml and release.json with the verified image digest pair. Stack deployment is verified separately in the following step.`);
  console.log(`Promoted source ${sha} as deployment commit ${commit}.`);
  return true;
}

if (import.meta.main) {
  try { promote(); } catch (error) { fail(error); }
}
