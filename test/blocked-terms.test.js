import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateConfig } from '../src/identity.js';
import { blockedTermMatcher, scanDiff } from '../src/secrets.js';
import { git, makeSandbox, pctx, readConfig, remoteHead, write } from './helpers.js';

test('blocked terms match whole words, ignoring case, accents and separators', () => {
  const has = blockedTermMatcher(['Acme', 'Proyecto Fénix', 'c++']);
  for (const text of ['ACME', 'acme-api', 'see acme.example', 'x_acme_y', 'proyecto fenix', 'PROYECTO-FÉNIX', 'in C++ code']) {
    assert.equal(has(text), true, text);
  }
  for (const text of ['acmeology', 'pacme', 'acme2', 'proyecto', 'fenix', '']) assert.equal(has(text), false, text);
  assert.equal(blockedTermMatcher([])('anything'), false);
});

test('scanDiff reports a blocked term only on added lines', () => {
  const diff = '--- a/n.md\n+++ b/n.md\n@@ -1,1 +1,2 @@\n-about acme\n+fine\n+about Acme\n';
  assert.deepEqual(scanDiff(diff, { blockedTerms: ['acme'] }), [{ file: 'n.md', line: 2, rule: 'blocked-term' }]);
  assert.deepEqual(scanDiff(diff), []);
});

test('sync blocks terms in text, new file names and the commit message without committing', (t) => {
  const sb = makeSandbox(t, ['--blocked-term', 'acme']);
  assert.deepEqual(readConfig(sb).blockedTerms, ['acme']);
  assert.match(pctx(sb, ['doctor']).stdout, /^Blocked terms: 1$/m);
  const before = remoteHead(sb);
  const notes = path.join(sb.context, 'projects', 'web.md');
  const blocked = (args = []) => {
    const r = pctx(sb, ['sync', ...args]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /blocked: blocked terms found, nothing was committed/);
    assert.equal(remoteHead(sb), before);
    return r.stderr;
  };

  write(notes, 'ok\nwe also touched ACME today\n');
  assert.match(blocked(), /projects\/web\.md:2 \(blocked-term\)/);
  assert.equal(pctx(sb, ['scan']).status, 2);

  write(notes, 'ok\n');
  const named = write(path.join(sb.context, 'sessions', '2026-01-01-1000-acme-api-laptop.md'), 'ok\n');
  assert.match(blocked(), /acme-api-laptop\.md \(blocked-term in file name\)/);

  fs.rmSync(named);
  assert.match(blocked(['-m', 'notes about acme']), /commit message \(blocked-term\)/);

  assert.equal(pctx(sb, ['sync']).status, 0);
  assert.notEqual(remoteHead(sb), before);
});

test('text that was already in the repo does not block later saves', (t) => {
  const sb = makeSandbox(t);
  const old = write(path.join(sb.context, 'projects', 'acme.md'), 'acme history\n');
  assert.equal(pctx(sb, ['sync']).status, 0);
  assert.equal(pctx(sb, ['setup', sb.remote, '--blocked-term', 'acme']).status, 0);
  fs.appendFileSync(old, 'unrelated line\n');
  assert.equal(pctx(sb, ['sync']).status, 0);
});

test('the global list also covers teams, and a team list replaces it', (t) => {
  const sb = makeSandbox(t, ['--blocked-term', 'acme']);
  const team = path.join(sb.root, 'team.git');
  git(['init', '-q', '--bare', '-b', 'main', team]);
  assert.equal(pctx(sb, ['team', 'add', 'studio', team]).status, 0);
  write(path.join(sb.pctxHome, 'teams', 'studio', 'projects', 'web.md'), 'acme\n');
  const r = pctx(sb, ['sync']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /team studio: blocked/);

  const config = readConfig(sb);
  config.teams[0].blockedTerms = [];
  write(path.join(sb.pctxHome, 'config.json'), JSON.stringify(config));
  assert.equal(pctx(sb, ['sync']).status, 0);
});

test('invalid blockedTerms are rejected', () => {
  for (const bad of ['acme', [''], ['--'], [1]]) {
    assert.throws(() => validateConfig({ blockedTerms: bad }), /blockedTerms/);
    assert.throws(() => validateConfig({ teams: [{ name: 'a', dir: '/x', blockedTerms: bad }] }), /teams\[a\]\.blockedTerms/);
  }
});
