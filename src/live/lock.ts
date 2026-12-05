/**
 * Single-instance lock for the live worker: a pidfile created with O_EXCL. A stale file (its process is
 * gone) is replaced; a live one aborts the start. Two workers would both submit transactions for the same
 * decisions, so this is a safety guard, not a convenience.
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export class LockHeldError extends Error {
  constructor(
    readonly file: string,
    readonly pid: number,
  ) {
    super(`another worker is running (pid ${pid}, lock ${file}); stop it first (or delete the lock if that process is not a worker)`);
  }
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Acquire the lock; returns a release function (idempotent; only removes the file if it is still ours). */
export function acquireLock(file: string, pid = process.pid): () => void {
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, `${pid}\n`);
      closeSync(fd);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          if (Number(readFileSync(file, 'utf8').trim()) === pid) unlinkSync(file);
        } catch {
          /* already gone */
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let other = Number.NaN;
      try {
        other = Number(readFileSync(file, 'utf8').trim());
      } catch {
        /* vanished between open and read: retry */
      }
      if (alive(other) && other !== pid) throw new LockHeldError(file, other);
      try {
        unlinkSync(file); // stale
      } catch {
        /* retry anyway */
      }
    }
  }
  throw new Error(`could not acquire the worker lock ${file}`);
}
