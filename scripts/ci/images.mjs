import { execute, fail, imageDigest, output, repositories, sourceIsCurrent, sourceRevision, summary } from './lib.mjs';

export function registryDigest(reference, { allowMissing = false, run = execute } = {}) {
  const result = run('docker', ['buildx', 'imagetools', 'inspect', reference, '--format', '{{.Manifest.Digest}}'], { allowFailure: true });
  if (result.status !== 0) {
    const message = (result.stderr || '') + (result.stdout || '');
    if (allowMissing && !/denied|unauthori[sz]ed|forbidden/i.test(message) && /not found|manifest unknown|name unknown/i.test(message)) return null;
    throw new Error(`Registry lookup failed for ${reference}; verify registry permissions and availability`);
  }
  return imageDigest(result.stdout.trim());
}

function probe(sha) {
  for (const [service, repository] of Object.entries(repositories)) {
    const digest = registryDigest(`${repository}:sha-${sha}`, { allowMissing: true });
    output(`${service}_exists`, digest !== null);
    output(`${service}_digest`, digest || '');
    console.log(`${service}: ${digest ? 'reusing existing immutable image' : 'immutable tag is absent; build required'}`);
  }
}

function verify(sha) {
  const verified = {};
  for (const [service, repository] of Object.entries(repositories)) {
    const expected = imageDigest(process.env[`${service.toUpperCase()}_EXPECTED_DIGEST`]);
    const actual = registryDigest(`${repository}:sha-${sha}`);
    if (actual !== expected) throw new Error(`${service} immutable tag differs from the resolved build digest`);
    const reference = `${repository}@${actual}`;
    execute('docker', ['pull', '--platform', 'linux/amd64', reference]);
    const metadata = JSON.parse(execute('docker', ['image', 'inspect', reference, '--format', '{{json .}}']).stdout);
    if (metadata.Os !== 'linux' || metadata.Architecture !== 'amd64') throw new Error(`${service} image must be linux/amd64`);
    if (metadata.Config?.Labels?.['org.opencontainers.image.revision'] !== sha) throw new Error(`${service} image revision does not match the source commit`);
    verified[service] = reference;
    output(`${service}_digest`, actual);
    console.log(`Verified ${reference} at source ${sha}`);
  }
  summary(`### Verified Maya images\n\nSource: \`${sha}\`\n\n- API: \`${verified.api}\`\n- Admin: \`${verified.admin}\`\n\nBoth images are linux/amd64 and report the same source revision.`);
}

export function aliases(sha, { run = execute, env = process.env, log = console.log } = {}) {
  sourceRevision(sha);
  if (!sourceIsCurrent(sha, env.GITHUB_REF_NAME, run)) {
    log('A newer source commit is present; branch aliases will not be changed.');
    return false;
  }
  const branch = env.GITHUB_REF_NAME;
  // Validate the complete verified pair before making either alias mutable.
  const digests = Object.fromEntries(Object.keys(repositories).map(service => [service, imageDigest(env[`${service.toUpperCase()}_DIGEST`])]));
  const tags = branch === 'publish' ? [branch, 'latest'] : [branch];
  for (const [service, repository] of Object.entries(repositories)) {
    const digest = digests[service];
    for (const tag of tags) {
      // Do not turn a single-platform schema2 image into an OCI index.
      run('docker', ['buildx', 'imagetools', 'create', '--prefer-index=false', '--tag', `${repository}:${tag}`, `${repository}@${digest}`]);
      if (registryDigest(`${repository}:${tag}`, { run }) !== digest) throw new Error(`${service}:${tag} does not match its verified image digest`);
    }
  }
  log(`Updated current ${branch} TCR image aliases.${branch === 'publish' ? ' Production Watchtower follows the publish tags.' : ''}`);
  return true;
}

if (import.meta.main) {
  try {
    const sha = sourceRevision();
    const action = { probe, verify, aliases }[process.argv[2]];
    if (!action) throw new Error('Expected images.mjs probe, verify or aliases');
    action(sha);
  } catch (error) { fail(error); }
}
