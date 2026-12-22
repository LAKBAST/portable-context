import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'pctx.js');

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
};

export function git(args) {
  const r = spawnSync('git', args, { encoding: 'utf8', env: ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

export function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

export function pctx(sb, args, { input = '', cwd = sb.work } = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], { env: sb.env, cwd, input, encoding: 'utf8', timeout: 90_000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// A device with its own home and a local bare repo as the context remote.
export function makeSandbox(t, setupArgs = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pctx-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const home = path.join(root, 'home');
  const pctxHome = path.join(root, 'pctx');
  const sb = { root, remote: path.join(root, 'remote.git'), work: path.join(root, 'work'), pctxHome, context: path.join(pctxHome, 'context') };
  for (const dir of [home, sb.work]) fs.mkdirSync(dir, { recursive: true });
  sb.env = {
    ...ENV,
    HOME: home,
    USERPROFILE: home,
    PCTX_HOME: pctxHome,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CODEX_HOME: path.join(home, '.codex'),
    ANTIGRAVITY_CONFIG_DIR: path.join(home, '.gemini', 'config'),
  };
  git(['init', '-q', '--bare', '-b', 'main', sb.remote]);
  const r = pctx(sb, ['setup', sb.remote, '--device', 'laptop', ...setupArgs]);
  assert.equal(r.status, 0, r.stderr);
  return sb;
}

export function projectRepo(sb, name, origin) {
  const dir = path.join(sb.work, name);
  git(['init', '-q', dir]);
  git(['-C', dir, 'remote', 'add', 'origin', origin]);
  return dir;
}

export function readConfig(sb) {
  return JSON.parse(fs.readFileSync(path.join(sb.pctxHome, 'config.json'), 'utf8'));
}

export function remoteHead(sb) {
  return git(['--git-dir', sb.remote, 'rev-parse', 'main']).trim();
}
