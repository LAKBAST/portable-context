import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.js';
import { buildContext, resolveScope, saveConfig } from '../src/context.js';
import { resolveReviewConfig, validateConfig } from '../src/identity.js';
import { cliPath } from '../src/integrations.js';
import { readSessions, runReview } from '../src/review.js';
import { scheduledCommand } from '../src/scheduler.js';

const tmpDirs = [];
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const date = (day, hour = 12) => new Date(2026, 11, day, hour);
const MARKER = 'REVIEW-PRIVATE-FIXTURE-CONTENT';

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function directory(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pctx-review-test-'));
  tmpDirs.push(root);
  const home = directory(root, 'home');
  const pctxHome = directory(home, '.pctx');
  const claudeDir = directory(home, '.claude');
  const codexDir = directory(home, '.codex');
  const env = {
    HOME: home, USERPROFILE: home, PCTX_HOME: pctxHome,
    PCTX_CLAUDE_DIR: claudeDir, PCTX_CODEX_DIR: codexDir,
    CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir,
    ANTIGRAVITY_CONFIG_DIR: path.join(home, '.gemini', 'config'),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const config = { contextDir: directory(pctxHome, 'context'), device: 'test', skillName: 'save-context' };
  saveConfig(config);
  const reviewDir = path.join(pctxHome, 'review');
  return { root, config, claudeDir, codexDir, reviewDir, pctxHome };
}

function fixture(sb, source, name, records, activity) {
  const dir = source === 'claude' ? path.join(sb.claudeDir, 'projects', 'encoded-project') : path.join(sb.codexDir, 'sessions', '2026', '12', '14');
  const file = write(path.join(dir, `${name}.jsonl`), records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  fs.utimesSync(file, activity, activity);
  return file;
}

function session(sb, source, name, cwd, activity) {
  return fixture(sb, source, name, source === 'claude'
    ? [{ cwd, timestamp: activity.toISOString(), message: MARKER }]
    : [{ type: 'session_meta', payload: { cwd, timestamp: activity.toISOString() } }, { type: 'message', text: MARKER }], activity);
}

function gitRepo(dir, remote) {
  const result = spawnSync('git', ['init', dir], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  if (remote) {
    const added = spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', remote], { encoding: 'utf8' });
    assert.equal(added.status, 0, added.stderr);
  }
  return dir;
}

test('review reads bounded JSONL headers from Claude and Codex and filters by mtime', (t) => {
  const sb = sandbox(t);
  const cwd = directory(sb.root, 'my project');
  fixture(sb, 'claude', 'header', [{ text: 'a'.repeat(5000) }, { cwd, timestamp: date(13).toISOString() }, { text: MARKER }], date(15));
  fixture(sb, 'claude', 'over-limit', [{ text: 'a'.repeat(256 * 1024) }, { cwd }], date(15));
  fixture(sb, 'claude', 'no-cwd', [{ text: MARKER }], date(15));
  session(sb, 'claude', 'old', cwd, date(13));
  session(sb, 'claude', 'equal', cwd, date(14));
  session(sb, 'codex', 'current', cwd, date(16));
  fixture(sb, 'codex', 'no-meta', [{ type: 'message', payload: { cwd } }], date(16));
  const unrelated = write(path.join(sb.codexDir, 'sessions', 'archive', '12', '14', 'unrelated.jsonl'), JSON.stringify({ type: 'session_meta', payload: { cwd } }));
  fs.utimesSync(unrelated, date(16), date(16));
  const claude = readSessions('claude', sb.claudeDir, date(14));
  assert.equal(claude.length, 3);
  assert.deepEqual(claude.find((entry) => entry.id === 'header.jsonl'), { source: 'claude', id: 'header.jsonl', cwd, lastActivity: date(15).toISOString() });
  assert.equal(claude.filter((entry) => entry.cwd === null).length, 2);
  const codex = readSessions('codex', sb.codexDir, date(14));
  assert.equal(codex.length, 2);
  assert.equal(codex.find((entry) => entry.id === 'current.jsonl').cwd, cwd);
  assert.equal(codex.find((entry) => entry.id === 'no-meta.jsonl').cwd, null);
  assert.ok(!JSON.stringify([claude, codex]).includes(MARKER));
});

test('review groups projects, compares local calendar dates, and reports only metadata', (t) => {
  const sb = sandbox(t);
  const alpha = gitRepo(directory(sb.root, 'alpha'));
  const beta = gitRepo(directory(sb.root, 'beta'));
  const conflict = gitRepo(directory(sb.root, 'conflict'));
  const teamA = directory(sb.root, 'team-a');
  const teamB = directory(sb.root, 'team-b');
  sb.config.teams = [{ name: 'a', dir: teamA }, { name: 'b', dir: teamB }];
  for (const dir of [teamA, teamB]) write(path.join(dir, 'projects', 'conflict.md'), 'notes');
  write(path.join(sb.config.contextDir, 'projects', 'alpha.md'), 'notes');
  write(path.join(sb.config.contextDir, 'sessions', '2026-12-15-0900-alpha-test.md'), 'saved');
  write(path.join(sb.config.contextDir, 'sessions', '2026-12-29-0900-alpha-test.md'), 'future');
  session(sb, 'claude', 'same-day', alpha, date(15, 23));
  session(sb, 'claude', 'unsaved', alpha, date(16));
  session(sb, 'codex', 'unsaved', alpha, date(17));
  session(sb, 'codex', 'missing', beta, date(16));
  session(sb, 'claude', 'context', sb.config.contextDir, date(16));
  session(sb, 'claude', 'team', teamA, date(16));
  session(sb, 'claude', 'conflict', conflict, date(16));
  session(sb, 'claude', 'scratch', directory(sb.root, 'scratch'), date(16));
  session(sb, 'codex', 'deleted', path.join(sb.root, 'absent'), date(16));
  session(sb, 'codex', 'no-cwd', undefined, date(16));
  const report = runReview(sb.config, { since: '2026-12-14', now: date(18) });
  assert.deepEqual(report.sources, [
    { source: 'claude', supported: true, sessions: 6, withoutProject: 4 },
    { source: 'codex', supported: true, sessions: 4, withoutProject: 2 },
    { source: 'antigravity', supported: false },
  ]);
  assert.deepEqual(report.findings.map(({ projectId, type, sessionCount, lastSaved }) => ({ projectId, type, sessionCount, lastSaved })), [
    { projectId: 'alpha', type: 'unsaved', sessionCount: 2, lastSaved: '2026-12-15' },
    { projectId: 'beta', type: 'unsaved', sessionCount: 1, lastSaved: null },
    { projectId: 'beta', type: 'missing-project-file', sessionCount: 1, lastSaved: null },
  ]);
  assert.equal(report.findings[0].lastActivity, date(17).toISOString());
  const raw = fs.readFileSync(path.join(sb.reviewDir, 'report.json'), 'utf8');
  assert.ok(!raw.includes(MARKER));
  assert.deepEqual(JSON.parse(raw), report);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sb.reviewDir, 'state.json'), 'utf8')), { lastRunAt: date(18).toISOString() });
  const next = runReview(sb.config, { now: date(19) });
  assert.equal(next.since, date(18).toISOString());
  assert.deepEqual(next.findings, []);
  assert.deepEqual(fs.readdirSync(sb.reviewDir).sort(), ['report.json', 'state.json']);
});

test('review follows isolated team scope, aliases, and available private notes', (t) => {
  const sb = sandbox(t);
  const shared = gitRepo(directory(sb.root, 'shared'));
  const privateDir = gitRepo(directory(sb.root, 'private'));
  const personal = gitRepo(directory(sb.root, 'personal'));
  const corporate = gitRepo(directory(sb.root, 'corporate'), 'https://git.example/acme/app.git');
  const second = gitRepo(directory(sb.root, 'second'), 'https://git.example/acme/second.git');
  sb.config.teams = [{ name: 'acme', dir: shared, privateDir, isolated: true, namespaces: ['git.example/acme'], aliases: { old: 'git.example/acme/app' } }];
  const { projectId } = resolveScope(sb.config, { cwd: corporate });
  write(path.join(sb.config.contextDir, 'sessions', `2026-12-17-0900-${projectId}-test.md`), 'personal');
  write(path.join(sb.config.contextDir, 'projects', `${projectId}.md`), 'personal');
  write(path.join(privateDir, 'sessions', '2026-12-14-0900-old-test.md'), 'private');
  write(path.join(privateDir, 'projects', 'old.md'), 'private');
  session(sb, 'claude', 'personal', personal, date(16));
  session(sb, 'codex', 'corporate', corporate, date(16));
  session(sb, 'codex', 'second', second, date(16));
  session(sb, 'claude', 'private-context', privateDir, date(16));
  const report = runReview(sb.config, { now: date(18), since: '2026-12-14' });
  const corporateFindings = report.findings.filter((finding) => finding.projectId === projectId);
  assert.equal(corporateFindings.length, 1);
  assert.equal(corporateFindings[0].scope, 'isolated:acme');
  assert.equal(corporateFindings[0].lastSaved, '2026-12-14');
  assert.equal(report.sources[0].withoutProject, 1);
  sb.config.review = { enabled: true };
  const isolated = buildContext(sb.config, corporate, null, {}, { now: date(18) });
  assert.match(isolated, new RegExp(`REVIEW: 1 unsaved session for ${projectId}`));
  assert.match(isolated, /REVIEW: 1 other project has unsaved work or missing notes/);
  assert.ok(!isolated.includes('REVIEW: 2 other'));
  const personalOutput = buildContext(sb.config, personal, null, {}, { now: date(18) });
  assert.match(personalOutput, /REVIEW: 1 unsaved session for personal/);
  assert.ok(!personalOutput.includes('other project'));
});

test('hook output is unchanged when review is disabled, absent, or corrupt', (t) => {
  const sb = sandbox(t);
  const cwd = gitRepo(directory(sb.root, 'app'));
  const opts = { now: date(18) };
  const original = buildContext(sb.config, cwd, null, {}, opts);
  session(sb, 'claude', 'app', cwd, date(16));
  runReview(sb.config, { since: '2026-12-14', now: date(18) });
  assert.equal(buildContext(sb.config, cwd, null, {}, opts), original);
  sb.config.review = { enabled: true };
  assert.match(buildContext(sb.config, cwd, null, {}, opts), /REVIEW: 1 unsaved session for app since 2026-12-14/);
  // Saving after the review clears the warning before the next run.
  const saved = path.join(sb.config.contextDir, 'sessions', '2026-12-18-1000-app-test.md');
  write(saved, 'saved');
  assert.ok(!buildContext(sb.config, cwd, null, {}, opts).includes('unsaved session'));
  fs.rmSync(saved);
  const reportFile = path.join(sb.reviewDir, 'report.json');
  write(reportFile, '{broken');
  assert.equal(buildContext(sb.config, cwd, null, {}, opts), original);
  write(reportFile, JSON.stringify({ since: date(14).toISOString(), findings: [null] }));
  assert.equal(buildContext(sb.config, cwd, null, {}, opts), original);
  fs.rmSync(reportFile);
  assert.equal(buildContext(sb.config, cwd, null, {}, opts), original);
});

test('review validates dates, defaults to seven days, and supports JSON and quiet CLI output', async (t) => {
  const sb = sandbox(t);
  const cwd = gitRepo(directory(sb.root, 'app'));
  session(sb, 'claude', 'app', cwd, date(16));
  const report = runReview(sb.config, { now: date(18) });
  assert.equal(report.since, date(11).toISOString());
  for (const since of ['bad', '2026-02-30', '2026-12-01-0000-extra']) assert.throws(() => runReview(sb.config, { since }), /Invalid --since/);
  const logs = [];
  t.mock.method(console, 'log', (line) => logs.push(line));
  assert.equal(await main(['review', '--since', '2026-12-14', '--json']), 0);
  assert.equal(JSON.parse(logs.pop()).findings.length, 2);
  assert.equal(await main(['review', '--since', '2026-12-14', '--quiet']), 0);
  assert.deepEqual(logs, []);
  assert.equal(await main(['review', '--since', '2026-12-14']), 0);
  assert.match(logs.pop(), /antigravity: not supported/);
});

test('parallel manual reviews keep their report and checkpoint consistent', async (t) => {
  const sb = sandbox(t);
  const cwd = gitRepo(directory(sb.root, 'app'));
  session(sb, 'claude', 'app', cwd, date(16));
  const run = (since) => new Promise((resolve, reject) => {
    execFile(process.execPath, [cliPath(), 'review', '--since', since, '--json'], { timeout: 45_000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(JSON.parse(stdout));
    });
  });
  const reports = await Promise.all([run('2026-12-14'), run('2026-12-17')]);
  const saved = JSON.parse(fs.readFileSync(path.join(sb.reviewDir, 'report.json'), 'utf8'));
  const state = JSON.parse(fs.readFileSync(path.join(sb.reviewDir, 'state.json'), 'utf8'));
  assert.ok(reports.some((report) => report.date === saved.date && report.since === saved.since));
  assert.equal(state.lastRunAt, saved.date);
  assert.deepEqual(fs.readdirSync(sb.reviewDir).sort(), ['report.json', 'state.json']);
});

test('validateConfig checks opt-in review setting and defaults', () => {
  assert.deepEqual(resolveReviewConfig({}), { enabled: false, every: 'daily', at: '21:00' });
  assert.deepEqual(validateConfig({ review: { enabled: true } }).review, { enabled: true, every: 'daily', at: '21:00' });
  assert.doesNotThrow(() => validateConfig({ review: { enabled: false, every: 'weekly', at: '00:00' } }));
  for (const review of [null, [], true, {}, { enabled: 'true' }, { enabled: true, every: 'monthly' }, { enabled: true, at: '24:00' }, { enabled: true, at: '2:00' }, { enabled: true, at: null }, { enabled: true, extra: 1 }]) {
    assert.throws(() => validateConfig({ review }), /review/);
  }
});

test('review enable, status, disable and uninstall use exact Windows scheduler arguments', async (t) => {
  const sb = sandbox(t);
  const calls = [];
  let registered = false;
  const scheduler = { platform: 'win32', executor: (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === '/Create') registered = true;
    if (args[0] === '/Delete') registered = false;
    return { status: args[0] === '/Query' && !registered ? 1 : 0 };
  } };
  const run = (...args) => main(args, { scheduler });
  const logs = [];
  t.mock.method(console, 'log', (line) => logs.push(line));
  const command = scheduledCommand('win32');
  assert.match(command, /conhost\.exe" --headless "/);
  assert.ok(command.endsWith(`"${process.execPath}" "${cliPath()}" review --quiet`));
  const daily = ['schtasks', '/Create', '/TN', 'pctx-review', '/TR', command, '/SC', 'DAILY', '/ST', '21:00', '/F'];
  assert.equal(await run('review', 'enable'), 0);
  assert.deepEqual(calls.pop(), daily);
  assert.equal(await run('review', 'enable', '--every', 'weekly', '--at', '08:30'), 0);
  assert.deepEqual(calls.pop(), ['schtasks', '/Create', '/TN', 'pctx-review', '/TR', command, '/SC', 'WEEKLY', '/D', 'MON', '/ST', '08:30', '/F']);
  const readConfig = () => JSON.parse(fs.readFileSync(path.join(sb.pctxHome, 'config.json'), 'utf8'));
  assert.deepEqual(readConfig().review, { enabled: true, every: 'weekly', at: '08:30' });
  runReview(sb.config, { now: date(18) });
  assert.equal(await run('review', 'status'), 0);
  assert.deepEqual(calls.pop(), ['schtasks', '/Query', '/TN', 'pctx-review']);
  assert.match(logs.join('\n'), /Review task: registered/);
  assert.match(logs.join('\n'), /Review last run: .*0 finding/);
  assert.equal(await run('doctor'), 0);
  assert.deepEqual(calls.pop(), ['schtasks', '/Query', '/TN', 'pctx-review']);
  assert.equal(await run('review', 'disable'), 0);
  assert.deepEqual(calls.splice(0), [['schtasks', '/Query', '/TN', 'pctx-review'], ['schtasks', '/Delete', '/TN', 'pctx-review', '/F']]);
  assert.equal(readConfig().review.enabled, false);
  assert.equal(await run('review', 'disable'), 0);
  assert.deepEqual(calls.splice(0), [['schtasks', '/Query', '/TN', 'pctx-review']]);
  assert.equal(await run('review', 'enable'), 0);
  assert.equal(await run('uninstall'), 0);
  assert.deepEqual(calls.at(-1), ['schtasks', '/Delete', '/TN', 'pctx-review', '/F']);
  assert.equal(readConfig().review.enabled, false);
  assert.ok(fs.existsSync(path.join(sb.reviewDir, 'report.json')));
  assert.ok(fs.existsSync(path.join(sb.reviewDir, 'state.json')));
});

test('cron replaces its own line, keeps unrelated entries, and handles a missing crontab', async (t) => {
  sandbox(t);
  let cron = null;
  const calls = [];
  const scheduler = { platform: 'linux', executor: (command, args, options) => {
    calls.push([command, ...args]);
    if (args[0] === '-l') return cron === null ? { status: 1, stderr: 'no crontab for test' } : { status: 0, stdout: cron };
    cron = options.input;
    return { status: 0 };
  } };
  t.mock.method(console, 'log', () => {});
  const run = (...args) => main(args, { scheduler });
  assert.equal(await run('review', 'enable'), 0);
  assert.equal(cron, `0 21 * * * ${scheduledCommand('linux')} # pctx-review\n`);
  const other = '# comment\nMAILTO=""\n5 4 * * * /other/task\n\n';
  cron = other + cron;
  assert.equal(await run('review', 'enable', '--every', 'weekly', '--at', '07:05'), 0);
  const expected = `${other}5 7 * * 1 ${scheduledCommand('linux')} # pctx-review\n`;
  assert.equal(cron, expected);
  assert.equal(await run('review', 'enable', '--every', 'weekly', '--at', '07:05'), 0);
  assert.equal(cron, expected);
  assert.equal(await run('review', 'status'), 0);
  assert.equal(await run('review', 'disable'), 0);
  assert.equal(cron, other);
  cron = '# unrelated line without a trailing newline';
  assert.equal(await run('review', 'disable'), 0);
  assert.equal(cron, '# unrelated line without a trailing newline');
  assert.ok(calls.every(([command]) => command === 'crontab'));
  assert.equal(scheduledCommand('darwin', '/a path/node', "/b path/it's%pctx.js"), "'/a path/node' '/b path/it'\\''s\\%pctx.js' review --quiet");
});
