import { mkdtempSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const RETRY_MS = 100;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
// Windows may report sharing violations as permission errors during a rename
// or while removing a directory another process has open.
const CONTENTION_ERRORS = ['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'];

function processIsDead(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    // Permission errors do not establish that the owner is dead.
    return err.code === 'ESRCH';
  }
}

function removeEmptyDir(dir) {
  try {
    rmdirSync(dir);
  } catch (err) {
    if (err.code !== 'ENOENT' && !CONTENTION_ERRORS.includes(err.code)) throw err;
  }
}

function reclaimAbandonedLock(lock) {
  let entries;
  try {
    entries = readdirSync(lock);
  } catch (err) {
    if (err.code === 'ENOENT' || CONTENTION_ERRORS.includes(err.code)) return;
    throw err;
  }
  for (const entry of entries) {
    const owner = /^owner-(\d+)-[a-zA-Z0-9]+$/.exec(entry);
    if (owner && processIsDead(Number(owner[1]))) {
      rmSync(join(lock, entry), { force: true });
    }
  }
  // Never recursively delete the lock: another contender might have acquired it
  // since we inspected it. A live owner's directory is always non-empty.
  removeEmptyDir(lock);
}

// Publish a directory already containing its unique owner marker with one rename.
// This works on Windows and POSIX and leaves no gap with an ownerless live lock.
export function withGitLock(gitDir, operation, { waitMs }) {
  return withDirectoryLock(gitDir, operation, {
    waitMs,
    name: 'pctx-sync',
    busyMessage: 'Context repository is busy: timed out waiting for the sync lock; retry later',
  });
}

export function withDirectoryLock(dir, operation, { waitMs, name, busyMessage }) {
  const lock = join(dir, `${name}.lock`);
  const candidate = mkdtempSync(join(dir, `${name}-${process.pid}-`));
  const owner = basename(candidate).replace(`${name}-`, 'owner-');
  const until = performance.now() + Math.max(0, waitMs);
  let acquired = false;
  try {
    writeFileSync(join(candidate, owner), '');
    for (;;) {
      try {
        renameSync(candidate, lock);
        acquired = true;
        break;
      } catch (err) {
        if (!CONTENTION_ERRORS.includes(err.code)) throw err;
        reclaimAbandonedLock(lock);
        const remaining = until - performance.now();
        if (remaining <= 0) throw new Error(busyMessage);
        Atomics.wait(sleeper, 0, 0, Math.min(RETRY_MS, remaining));
      }
    }
    return operation();
  } finally {
    if (acquired) {
      rmSync(join(lock, owner), { force: true });
      removeEmptyDir(lock);
    } else {
      rmSync(candidate, { recursive: true, force: true });
    }
  }
}
