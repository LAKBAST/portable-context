import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import {
  configDir, git, isSafeRepoFile, latestProjectSave, localCalendarDay, parseSessionDate,
  projectContextRepos, resolveScope, reviewScopeKey, scopeDenial, teamList, validateConfig, validatePrivateDestination,
} from './context.js';
import { isInsideDir } from './identity.js';
import { withDirectoryLock } from './repo-lock.js';

const MAX_HEADER_BYTES = 256 * 1024;
const BLOCK_BYTES = 4096;
const CODEX_DATE_DIRS = [/^\d{4}$/, /^(?:0[1-9]|1[0-2])$/, /^(?:0[1-9]|[12]\d|3[01])$/];

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function entries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err;
  }
}

function* sessionFiles(dir, levels) {
  for (const entry of entries(dir)) {
    const file = join(dir, entry.name);
    if (levels.length && entry.isDirectory() && (!levels[0] || levels[0].test(entry.name))) {
      yield* sessionFiles(file, levels.slice(1));
    }
    if (!levels.length && entry.isFile() && entry.name.endsWith('.jsonl')) yield file;
  }
}

function parseHeader(line, source) {
  try {
    const record = JSON.parse(line);
    const meta = source === 'codex' ? (record.type === 'session_meta' ? record.payload : null) : record;
    if (typeof meta?.cwd !== 'string' || !isAbsolute(meta.cwd)) return null;
    return meta.cwd;
  } catch {
    return null;
  }
}

// Read complete JSONL records only, stopping at the first cwd or the header limit.
function readCwd(file, source) {
  const fd = openSync(file, 'r');
  const block = Buffer.alloc(BLOCK_BYTES);
  let pending = Buffer.alloc(0);
  try {
    for (let offset = 0; offset < MAX_HEADER_BYTES;) {
      const count = readSync(fd, block, 0, Math.min(block.length, MAX_HEADER_BYTES - offset), offset);
      if (!count) return pending.length ? parseHeader(pending.toString('utf8'), source) : null;
      offset += count;
      pending = Buffer.concat([pending, block.subarray(0, count)]);
      let end;
      while ((end = pending.indexOf(10)) !== -1) {
        const cwd = parseHeader(pending.subarray(0, end).toString('utf8'), source);
        if (cwd || source === 'codex') return cwd;
        pending = pending.subarray(end + 1);
      }
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

export function readSessions(source, root, since) {
  const sessions = [];
  const claude = source === 'claude';
  for (const file of sessionFiles(join(root, claude ? 'projects' : 'sessions'), claude ? [null] : CODEX_DATE_DIRS)) {
    try {
      const stat = statSync(file);
      if (stat.mtimeMs <= since.getTime()) continue;
      sessions.push({ source, id: basename(file), cwd: readCwd(file, source), lastActivity: stat.mtime.toISOString() });
    } catch (err) {
      // A session can disappear while an agent is deleting its history.
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return sessions;
}

function reviewSince(since, state, now) {
  if (since !== undefined) {
    if (typeof since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(since) || !parseSessionDate(`${since}-0000-review.md`)) {
      throw new Error('Invalid --since: expected YYYY-MM-DD');
    }
    return new Date(`${since}T00:00:00`);
  }
  if (typeof state?.lastRunAt === 'string') {
    const last = new Date(state.lastRunAt);
    if (Number.isFinite(last.getTime()) && last <= now) return last;
  }
  const weekAgo = new Date(now);
  weekAgo.setDate(weekAgo.getDate() - 7);
  return weekAgo;
}

function resolveSession(config, cwd, excluded) {
  try {
    if (!cwd || !statSync(cwd).isDirectory() || excluded.some((dir) => isInsideDir(cwd, dir))) return null;
    // Scratch folders and other directories outside a git repository are not projects.
    if (!git(cwd, ['rev-parse', '--is-inside-work-tree']).ok) return null;
    // Work that pctx is configured not to save is not pending work.
    if (scopeDenial(config, { cwd })) return null;
    const resolved = resolveScope(config, { cwd });
    return resolved.projectId && !resolved.conflict ? resolved : null;
  } catch {
    return null;
  }
}

function projectFindings(config, { resolved, sessions }, now) {
  let privateUsable = false;
  if (resolved.isolatedTeam?.privateDir) {
    try {
      validatePrivateDestination(config, resolved.isolatedTeam, git);
      privateUsable = true;
    } catch {
      // Same available private destinations as the hook.
    }
  }
  const repos = projectContextRepos(config, resolved, { privateUsable });
  const projectId = resolved.projectId;
  const saved = latestProjectSave(repos, projectId, localCalendarDay(now));
  const unsaved = sessions.filter((session) => !saved || localCalendarDay(new Date(session.lastActivity)) > saved.dayNumber);
  const hasNotes = repos.some(({ dir, alias }) => [projectId, alias].some((id) => id && isSafeRepoFile(dir, join(dir, 'projects', `${id}.md`))));
  const finding = (type, matching) => ({
    type, projectId, scope: reviewScopeKey(resolved), sessionCount: matching.length,
    lastActivity: matching.reduce((latest, session) => session.lastActivity > latest ? session.lastActivity : latest, ''),
    lastSaved: saved?.dateStr ?? null,
    sessions: matching,
  });
  return [
    ...(unsaved.length ? [finding('unsaved', unsaved)] : []),
    ...(!hasNotes ? [finding('missing-project-file', sessions)] : []),
  ];
}

export function reviewStatusData(reviewDir = join(configDir(), 'review')) {
  const state = readJson(join(reviewDir, 'state.json'));
  const report = readJson(join(reviewDir, 'report.json'));
  return {
    lastRunAt: typeof state?.lastRunAt === 'string' ? state.lastRunAt : null,
    findingCount: Array.isArray(report?.findings) ? report.findings.length : 0,
  };
}

export function runReview(config, {
  claudeDir = process.env.PCTX_CLAUDE_DIR || join(homedir(), '.claude'),
  codexDir = process.env.PCTX_CODEX_DIR || join(homedir(), '.codex'),
  reviewDir = join(configDir(), 'review'), since, now,
} = {}) {
  validateConfig(config, git);
  const excluded = [config.contextDir, ...teamList(config).flatMap((team) => [team.dir, team.privateDir])].filter(Boolean);
  if (excluded.some((dir) => isInsideDir(reviewDir, dir))) {
    throw new Error('Review data must be outside context and team repositories');
  }
  mkdirSync(reviewDir, { recursive: true, mode: 0o700 });
  // Keep the report and its checkpoint together when a manual and scheduled run overlap.
  return withDirectoryLock(reviewDir, () => collectReview(config, {
    claudeDir, codexDir, reviewDir, since, now: now ?? new Date(), excluded,
  }), {
    waitMs: 30_000,
    name: 'pctx-review',
    busyMessage: 'Review is busy: timed out waiting for the review lock; retry later',
  });
}

function collectReview(config, { claudeDir, codexDir, reviewDir, since, now, excluded }) {
  const start = reviewSince(since, readJson(join(reviewDir, 'state.json')), now);
  const groups = new Map();
  const resolvedCwds = new Map();
  const sources = [];
  for (const [source, root] of [['claude', claudeDir], ['codex', codexDir]]) {
    const sessions = readSessions(source, root, start);
    let withoutProject = 0;
    for (const session of sessions) {
      if (!resolvedCwds.has(session.cwd)) resolvedCwds.set(session.cwd, resolveSession(config, session.cwd, excluded));
      const resolved = resolvedCwds.get(session.cwd);
      if (!resolved) {
        withoutProject++;
        continue;
      }
      const key = JSON.stringify([reviewScopeKey(resolved), resolved.projectId]);
      if (!groups.has(key)) groups.set(key, { resolved, sessions: [] });
      groups.get(key).sessions.push(session);
    }
    sources.push({ source, supported: true, sessions: sessions.length, withoutProject });
  }
  sources.push({ source: 'antigravity', supported: false });
  const findings = [...groups.values()].flatMap((group) => projectFindings(config, group, now));
  const report = { date: now.toISOString(), since: start.toISOString(), sources, findings };
  writeJsonAtomic(join(reviewDir, 'report.json'), report);
  writeJsonAtomic(join(reviewDir, 'state.json'), { lastRunAt: report.date });
  return report;
}

export function formatReview(report) {
  return [
    `Review since ${report.since}: ${report.findings.length} finding(s).`,
    ...report.sources.map(({ source, supported, sessions, withoutProject }) => supported
      ? `${source}: ${sessions} session(s), ${withoutProject} without a project`
      : `${source}: not supported`),
    ...report.findings.map(({ projectId, scope, type, sessionCount, lastActivity, lastSaved }) =>
      `- ${projectId} (${scope}): ${type}, ${sessionCount} session(s), last activity ${lastActivity}, last saved ${lastSaved ?? 'never'}`),
  ].join('\n');
}
