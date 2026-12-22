import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runReview } from '../src/review.js';
import { validateConfig } from '../src/identity.js';
import { git, makeSandbox, pctx, projectRepo, readConfig, remoteHead, write } from './helpers.js';

const ALLOW = ['--allow-namespace', 'https://git.acme.example/platform/'];

test('allowedNamespaces is opt-in, saved by setup in canonical form and kept by later setups', (t) => {
  const open = makeSandbox(t);
  assert.equal('allowedNamespaces' in readConfig(open), false);
  assert.match(pctx(open, ['hook'], { cwd: open.work }).stdout, /# Portable context/);

  const sb = makeSandbox(t, ALLOW);
  assert.deepEqual(readConfig(sb).allowedNamespaces, ['git.acme.example/platform']);
  assert.equal(pctx(sb, ['setup', sb.remote]).status, 0);
  assert.deepEqual(readConfig(sb).allowedNamespaces, ['git.acme.example/platform']);
  assert.match(pctx(sb, ['doctor']).stdout, /^Allowed namespaces: git\.acme\.example\/platform$/m);
});

test('outside the allowed namespaces the hook stays silent and never touches the context repo', (t) => {
  const sb = makeSandbox(t, ALLOW);
  const inside = projectRepo(sb, 'api', 'git@git.acme.example:platform/api.git');
  const outside = projectRepo(sb, 'other', 'https://git.acme.example/platform-two/other.git');
  // A pending local commit would be pushed by a normal hook.
  write(path.join(sb.context, 'projects', 'api.md'), 'API-NOTES');
  git(['-C', sb.context, 'add', '-A']);
  git(['-C', sb.context, 'commit', '-q', '-m', 'pending']);
  const before = remoteHead(sb);

  for (const cwd of [outside, sb.work]) {
    const r = pctx(sb, ['hook'], { input: JSON.stringify({ cwd }) });
    assert.deepEqual([r.status, r.stdout], [0, '']);
  }
  const agy = pctx(sb, ['hook', '--format', 'antigravity'], { input: JSON.stringify({ workspacePaths: [outside] }) });
  assert.deepEqual(JSON.parse(agy.stdout), {});
  assert.equal(remoteHead(sb), before);

  assert.match(pctx(sb, ['hook'], { input: JSON.stringify({ cwd: inside }) }).stdout, /API-NOTES/);
  assert.notEqual(remoteHead(sb), before);
});

test('session-path, sync and team share refuse outside the allowed namespaces', (t) => {
  const sb = makeSandbox(t, ALLOW);
  const inside = projectRepo(sb, 'api', 'https://git.acme.example/platform/api.git');
  const outside = projectRepo(sb, 'other', 'https://git.other.example/me/other.git');
  write(path.join(sb.context, 'projects', 'api.md'), 'notes');
  const before = remoteHead(sb);

  for (const args of [['session-path'], ['session-path', '--private'], ['sync'], ['team', 'share', 'any']]) {
    for (const cwd of [outside, sb.work]) {
      const r = pctx(sb, args, { cwd });
      assert.equal(r.status, 1, args.join(' '));
      assert.match(r.stderr, /Not allowed here: .*allowedNamespaces/);
      assert.equal(r.stdout, '');
    }
  }
  assert.equal(pctx(sb, ['sync', '--cwd', outside], { cwd: inside }).status, 1);
  assert.equal(pctx(sb, ['session-path', '--project', 'git.other.example/me/other'], { cwd: inside }).status, 1);
  assert.equal(fs.existsSync(path.join(sb.context, 'sessions')), false);
  assert.equal(remoteHead(sb), before);

  assert.equal(pctx(sb, ['session-path'], { cwd: inside }).status, 0);
  assert.equal(pctx(sb, ['sync'], { cwd: inside }).status, 0);
  assert.notEqual(remoteHead(sb), before);
  // The context clone itself can always be maintained.
  assert.equal(pctx(sb, ['sync'], { cwd: sb.context }).status, 0);
});

test('a remote that differs only in casing is refused with a hint', (t) => {
  const sb = makeSandbox(t, ALLOW);
  const cwd = projectRepo(sb, 'api', 'https://git.acme.example/Platform/api.git');
  assert.match(pctx(sb, ['sync'], { cwd }).stderr, /differs only in path casing/);
});

test('review does not report projects outside the allowed namespaces', (t) => {
  const sb = makeSandbox(t, ALLOW);
  const inside = projectRepo(sb, 'api', 'https://git.acme.example/platform/api.git');
  const outside = projectRepo(sb, 'other', 'https://git.other.example/me/other.git');
  const claudeDir = path.join(sb.root, 'claude');
  for (const [name, cwd] of [['a', inside], ['b', outside]]) {
    write(path.join(claudeDir, 'projects', 'x', `${name}.jsonl`), `${JSON.stringify({ cwd })}\n`);
  }
  const report = runReview(readConfig(sb), {
    claudeDir, codexDir: path.join(sb.root, 'codex'), reviewDir: path.join(sb.root, 'review'),
  });
  assert.deepEqual([...new Set(report.findings.map((f) => f.projectId))], ['api']);
});

test('an invalid allowedNamespaces is rejected and never treated as unrestricted', (t) => {
  for (const bad of ['git.acme.example', [], [''], ['*'], [1]]) {
    assert.throws(() => validateConfig({ allowedNamespaces: bad }), /allowedNamespaces/);
  }
  const sb = makeSandbox(t);
  write(path.join(sb.pctxHome, 'config.json'), JSON.stringify({ ...readConfig(sb), allowedNamespaces: [] }));
  assert.match(pctx(sb, ['hook'], { input: JSON.stringify({ cwd: sb.work }) }).stdout, /^Portable context unavailable: Invalid allowedNamespaces/);
  assert.equal(pctx(sb, ['sync']).status, 1);
  assert.equal(pctx(sb, ['setup', sb.remote, '--allow-namespace', '*']).status, 1);
});
