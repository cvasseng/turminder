#!/usr/bin/env node
/**
 * The container image the build smoke-checked → ghcr.io (§36.6).
 *
 * Loads the archive `build.yml`'s container job saved, so what is pushed is
 * the image that passed §36.5 rather than a rebuild of it, then tags and
 * pushes it once per tag. The registry path is the repository's own,
 * lowercased because registries refuse uppercase and GitHub owners may have
 * it. The token reaches docker on stdin, never argv.
 *
 * CI tooling tier: node builtins only.
 *
 * Usage: node .github/push-image.mjs --archive <tar.gz> --tags <t1,t2,…>
 * Env:   GH_TOKEN, GITHUB_ACTOR, GITHUB_REPOSITORY
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const die = (msg) => {
  process.stderr.write(`push-image: ${msg}\n`);
  process.exit(1);
};

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? null : process.argv[i + 1];
};

const archive = arg('archive');
const tags = (arg('tags') ?? '').split(',').filter(Boolean);
if (!archive || !tags.length) die('usage: push-image.mjs --archive <tar.gz> --tags <t1,t2,…>');
if (!fs.existsSync(archive)) die(`no image archive at ${archive}`);

const { GH_TOKEN, GITHUB_ACTOR, GITHUB_REPOSITORY } = process.env;
if (!GH_TOKEN || !GITHUB_ACTOR || !GITHUB_REPOSITORY) {
  die('needs GH_TOKEN, GITHUB_ACTOR and GITHUB_REPOSITORY in the environment');
}

// docker's own stderr is inherited and says what went wrong; this names the
// step. The arguments are not echoed: the login's password is on stdin, but a
// tag is all they would add.
const docker = (args, input) => {
  try {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      input,
      stdio: [input === undefined ? 'inherit' : 'pipe', 'pipe', 'inherit'],
    }).trim();
  } catch {
    return die(`docker ${args[0]} failed`);
  }
};

// `docker load` names what it loaded; the build tags exactly one image.
const loaded = docker(['load', '--input', archive])
  .split('\n')
  .map((line) => /^Loaded image: (.+)$/.exec(line)?.[1])
  .filter(Boolean);
if (loaded.length !== 1)
  die(`expected one image in ${archive}, docker loaded: ${loaded.join(', ') || 'none'}`);
const source = loaded[0];

const repo = `ghcr.io/${GITHUB_REPOSITORY.toLowerCase()}`;
docker(['login', 'ghcr.io', '--username', GITHUB_ACTOR, '--password-stdin'], GH_TOKEN);

for (const tag of tags) {
  docker(['tag', source, `${repo}:${tag}`]);
  docker(['push', '--quiet', `${repo}:${tag}`]);
  process.stdout.write(`pushed ${repo}:${tag}\n`);
}

const digest = docker([
  'image',
  'inspect',
  '--format',
  '{{index .RepoDigests 0}}',
  `${repo}:${tags[0]}`,
]);
process.stdout.write(`digest ${digest}\n`);
docker(['logout', 'ghcr.io']);
