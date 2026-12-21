import { spawnSync } from 'node:child_process';
import { cliPath } from './integrations.js';

const TASK = 'pctx-review';
const MARKER = /(?:^|\s)# pctx-review\s*$/;

function execute(executor, command, args, input) {
  const result = executor(command, args, {
    encoding: 'utf8', windowsHide: true, timeout: 15_000,
    env: { ...process.env, LC_ALL: 'C' },
    ...(input === undefined ? {} : { input }),
  });
  if (result.error) throw new Error(`${command}: ${result.error.message}`);
  return result;
}

function checked(result, command) {
  if (result.status !== 0) throw new Error(`${command}: ${result.stderr?.trim() || 'command failed'}`);
  return result;
}

function readCrontab(executor) {
  const result = execute(executor, 'crontab', ['-l']);
  if (result.status !== 0 && /no crontab for/i.test(result.stderr ?? '')) return '';
  return checked(result, 'crontab -l').stdout ?? '';
}

function shellQuote(path) {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

export function scheduledCommand(platform = process.platform, node = process.execPath, cli = cliPath()) {
  if (platform === 'win32') {
    // A headless console host keeps the daily run from flashing a terminal window.
    const conhost = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\conhost.exe`;
    return `"${conhost}" --headless "${node}" "${cli}" review --quiet`;
  }
  // Cron treats percent signs as newlines even inside shell quotes.
  return `${shellQuote(node)} ${shellQuote(cli)} review --quiet`.replaceAll('%', '\\%');
}

function updateCrontab(executor, line = null) {
  const previous = readCrontab(executor);
  const lines = previous.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const kept = lines.filter((entry) => !MARKER.test(entry));
  if (!line && kept.length === lines.length) return;
  if (line) kept.push(line);
  const next = kept.length ? `${kept.join('\n')}\n` : '';
  if (next !== previous) checked(execute(executor, 'crontab', ['-'], next), 'crontab -');
}

export function registerReviewTask(review, { platform = process.platform, executor = spawnSync } = {}) {
  const command = scheduledCommand(platform);
  if (platform === 'win32') {
    const args = ['/Create', '/TN', TASK, '/TR', command, '/SC', review.every.toUpperCase()];
    if (review.every === 'weekly') args.push('/D', 'MON');
    args.push('/ST', review.at, '/F');
    checked(execute(executor, 'schtasks', args), 'schtasks /Create');
    return;
  }
  const [hour, minute] = review.at.split(':').map(Number);
  updateCrontab(executor, `${minute} ${hour} * * ${review.every === 'weekly' ? '1' : '*'} ${command} # ${TASK}`);
}

export function isReviewTaskRegistered({ platform = process.platform, executor = spawnSync } = {}) {
  if (platform === 'win32') {
    return execute(executor, 'schtasks', ['/Query', '/TN', TASK]).status === 0;
  }
  return readCrontab(executor).split('\n').some((line) => MARKER.test(line));
}

export function removeReviewTask(options = {}) {
  const { platform = process.platform, executor = spawnSync } = options;
  if (platform === 'win32') {
    if (isReviewTaskRegistered(options)) {
      checked(execute(executor, 'schtasks', ['/Delete', '/TN', TASK, '/F']), 'schtasks /Delete');
    }
    return;
  }
  updateCrontab(executor);
}
