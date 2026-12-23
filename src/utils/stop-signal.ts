import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const LOCK_FILE = path.join(process.cwd(), 'output', 'cron.lock');
export const STOP_FILE = path.join(process.cwd(), 'output', 'stop.signal');

// Per-platform lock/stop files. A platform with its own lock can run CONCURRENTLY with the global
// pipeline (e-commerce `full`/`demo` + the main Talabat grocery crawl, which all share LOCK_FILE),
// while two runs of the SAME platform still exclude each other. Each platform also gets its own stop
// signal so stopping one never clobbers another's (e.g. /api/stop targeting the Talabat crawl must
// not silently clear a stop meant for Deliveroo, or vice-versa).
export const DELIVEROO_LOCK_FILE = path.join(process.cwd(), 'output', 'cron.grocery.deliveroo.lock');
export const DELIVEROO_STOP_FILE = path.join(process.cwd(), 'output', 'stop.grocery.deliveroo.signal');
export const NOON_LOCK_FILE = path.join(process.cwd(), 'output', 'cron.grocery.noon.lock');
export const NOON_STOP_FILE = path.join(process.cwd(), 'output', 'stop.grocery.noon.signal');
// Shopping bulk pipeline (src/shopping): its own lock and stop signal
export const SHOPPING_BULK_LOCK_FILE = path.join(process.cwd(), 'output', 'shopping-bulk.lock');
export const SHOPPING_BULK_STOP_FILE = path.join(process.cwd(), 'output', 'stop.shopping-bulk.signal');
export const SHOPPING_ENRICH_LOCK_FILE = path.join(process.cwd(), 'output', 'shopping-enrich.lock');
export const SHOPPING_ENRICH_STOP_FILE = path.join(process.cwd(), 'output', 'stop.shopping-enrich.signal');
export const POPULAR_REFRESH_LOCK_FILE = path.join(process.cwd(), 'output', 'popular-refresh.lock');
export const POPULAR_REFRESH_STOP_FILE = path.join(process.cwd(), 'output', 'stop.popular-refresh.signal');

export function shouldStop(stopFile: string = STOP_FILE): boolean {
  return fs.existsSync(stopFile);
}

export function clearStopSignal(stopFile: string = STOP_FILE): void {
  try { fs.unlinkSync(stopFile); } catch {}
}

export type LockMode = 'full' | 'demo' | 'grocery' | 'shopping-bulk' | 'dining-auto' | 'shopping-enrich' | 'popular-refresh';

export interface LockInfo { pid: number; startedAt: string; mode?: LockMode; host?: string }

/**
 * Whether the process that wrote this lock is still running. A lock written on another host (a previous container
 * after a deploy, another machine) is stale even if some process now has the same PID — containers reuse low PIDs,
 * so a PID check alone would block runs forever after a restart.
 */
export function isLockHeld(lock: LockInfo | null, host: string = os.hostname()): boolean {
  if (!lock || !Number.isInteger(lock.pid)) return false;
  if (lock.host && lock.host !== host) return false;
  if (lock.pid === process.pid) return true;
  try {
    process.kill(lock.pid, 0);
  } catch (e: any) {
    if (e?.code !== 'EPERM') return false; // gone (EPERM: alive, owned by another user)
  }
  // Linux: a PID now used by a different program (e.g. reused after a restart) does not hold a pipeline's lock
  const script = lock.mode ? LOCK_SCRIPT[lock.mode] : undefined;
  if (script) {
    try {
      const cmd = fs.readFileSync(`/proc/${lock.pid}/cmdline`, 'utf8');
      if (cmd && !cmd.includes(script)) return false;
    } catch { /* no /proc (macOS) or unreadable: trust the PID */ }
  }
  return true;
}

/** Script name each CLI-run pipeline's process carries in its command line. */
const LOCK_SCRIPT: Partial<Record<LockMode, string>> = { 'shopping-bulk': 'shopping-bulk.cli', 'dining-auto': 'dining-auto.cli' };

export function acquireLock(mode: LockMode = 'full', lockFile: string = LOCK_FILE): boolean {
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    if (fs.existsSync(lockFile)) {
      const lock = readLock(lockFile);
      if (isLockHeld(lock)) {
        console.warn(`[cron] Pipeline already running (PID ${lock!.pid}, started ${lock!.startedAt}). Skipping.`);
        return false;
      }
      console.warn('[cron] Stale lock found — previous run exited without cleanup. Proceeding.');
    }
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), mode, host: os.hostname() }));
    return true;
  } catch (e: any) {
    console.error(`[cron] Failed to acquire lock: ${e.message}`);
    return false;
  }
}

export function releaseLock(lockFile: string = LOCK_FILE): void {
  try { fs.unlinkSync(lockFile); } catch {}
}

export function readLock(lockFile: string = LOCK_FILE): LockInfo | null {
  if (!fs.existsSync(lockFile)) return null;
  try { return JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { return null; }
}
