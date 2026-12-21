import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';

/** Which server this is. The hostname alone is not enough: it can be copied, empty or the same on two servers. */
export interface Machine {
  host: string;
  /** Derived from the operating system's machine id; null when there is none (then no live run is possible) */
  id: string | null;
}

export function readMachine(readFile: (path: string) => string = p => fs.readFileSync(p, 'utf8'), host: string = os.hostname()): Machine {
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    let raw = '';
    try { raw = readFile(file).trim(); } catch { continue; }
    if (!/^[0-9a-f]{32}$/.test(raw) || /^0+$/.test(raw)) continue;
    // The raw id is meant to stay on the machine (man machine-id), so only a digest is shown
    return { host, id: createHash('sha256').update(`peppy-crawl-trial:${raw}`).digest('hex').slice(0, 16) };
  }
  return { host, id: null };
}
