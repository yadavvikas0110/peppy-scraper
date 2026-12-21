import { execFile } from 'child_process';
import { readFile } from 'fs/promises';

const MB = 1024 * 1024;

/**
 * Memory of these processes together. Pages they share are counted for each of them, so the figure is somewhat too high,
 * which is the safe side for a limit. null = could not be measured.
 */
export async function residentMb(pids: number[]): Promise<number | null> {
  if (!pids.length) return null;
  const kb = process.platform === 'linux' ? await fromProc(pids) : await fromPs(pids);
  return kb === null ? null : Math.round(kb / 1024);
}

async function fromProc(pids: number[]): Promise<number | null> {
  const each = await Promise.all(pids.map(async pid => {
    try { return Number(/^VmRSS:\s+(\d+)/m.exec(await readFile(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0); } catch { return 0; }
  }));
  return each.reduce((a, b) => a + b, 0) || null;
}

const fromPs = (pids: number[]): Promise<number | null> => new Promise(resolve => {
  execFile('ps', ['-o', 'rss=', '-p', pids.join(',')], { timeout: 5000 }, (_e, out) => {
    resolve(out.split('\n').reduce((sum, line) => sum + (Number(line.trim()) || 0), 0) || null);
  });
});

/** Memory still available: the container's limit where there is one, otherwise the server's */
export const availableMb = (): number => Math.floor(process.availableMemory() / MB);
