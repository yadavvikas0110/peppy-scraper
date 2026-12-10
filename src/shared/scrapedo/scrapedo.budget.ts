import * as os from 'os';
import { createMongoConnection, MongoConnection } from '../db/mongo';

/**
 * One Scrape.do concurrency budget shared by every scraper process on every server.
 *
 * The plan allows N requests at once across the whole account, but each process (shopping on one server, grocery and
 * dining on another) used to have its own fixed limit. Fixed limits either add up to more than the plan allows
 * (requests rejected with 429) or leave slots unused whenever one pipeline is idle.
 *
 * With SCRAPE_DO_TOTAL_CONCURRENCY set (e.g. 190), every process reports how many requests it wants right now
 * (running + waiting) to a small `scrapedo_budget` collection every few seconds, reads what the others want, and
 * resizes its own limit to its share: a busy process gets what idle ones are not using. Unset = off (old behaviour).
 */

export const SCRAPE_DO_BUDGET_COLLECTION = 'scrapedo_budget';
const PLAN_MAX = 200;
const HEARTBEAT_MS = 3000;
const STALE_MS = 12_000;
const IDLE_STOP_MS = 20_000;
/** Slots a process may use before it has heard from the others (its first heartbeat runs at once) */
const STARTUP_SLOTS = 1;

/** Total requests at once for all processes together, or 0 when the shared budget is off. */
export function scrapeDoTotalConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const n = Math.floor(Number(env.SCRAPE_DO_TOTAL_CONCURRENCY));
  return Number.isFinite(n) && n > 0 ? Math.min(n, PLAN_MAX) : 0;
}

/**
 * Split `total` slots between processes by what each one wants: nobody gets more than it asks for, and what a process
 * does not need goes to the others (water-filling). Every process with demand gets at least 1.
 */
export function allocateShares(total: number, demands: Record<string, number>): Record<string, number> {
  const ids = Object.keys(demands).sort((a, b) => demands[a] - demands[b] || a.localeCompare(b));
  const out: Record<string, number> = {};
  let left = Math.max(0, Math.floor(total));
  ids.forEach((id, i) => {
    const fair = Math.floor(left / (ids.length - i));
    const share = Math.max(1, Math.min(Math.max(1, Math.floor(demands[id])), fair));
    out[id] = share;
    left = Math.max(0, left - share);
  });
  return out;
}

/** Semaphore whose size can change while requests are running. */
export class ResizableLimiter {
  private active = 0;
  private queue: Array<() => void> = [];
  constructor(private capacity: number) {}

  get running(): number { return this.active; }
  get waiting(): number { return this.queue.length; }
  get size(): number { return this.capacity; }

  setCapacity(n: number): void {
    this.capacity = Math.max(1, Math.floor(n));
    this.drain();
  }

  async wrap<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active < this.capacity) this.active++;
    else await new Promise<void>(resolve => this.queue.push(resolve));
    try {
      return await fn();
    } finally {
      this.active--;
      this.drain();
    }
  }

  private drain(): void {
    while (this.queue.length && this.active < this.capacity) {
      this.active++;
      this.queue.shift()!();
    }
  }
}

interface BudgetDoc { _id: string; demand: number; running?: number; at: Date; host?: string; pid?: number }

export interface BudgetStore {
  report(id: string, demand: number, running: number, now: Date): Promise<void>;
  readActive(since: Date): Promise<BudgetDoc[]>;
  remove(id: string): Promise<void>;
  close(): Promise<void>;
}

/** Budget state in MongoDB, on its own connection so it can be closed when the process goes idle. */
export function mongoBudgetStore(env: NodeJS.ProcessEnv = process.env): BudgetStore {
  let conn: MongoConnection | null = null;
  const col = async () => {
    conn ??= createMongoConnection({ env, logger: { log() {}, warn() {} }, options: { maxPoolSize: 2 } });
    return (await conn.getDb()).collection<BudgetDoc>(SCRAPE_DO_BUDGET_COLLECTION);
  };
  return {
    async report(id, demand, running, now) {
      await (await col()).updateOne({ _id: id }, { $set: { demand, running, at: now, host: os.hostname(), pid: process.pid } }, { upsert: true });
    },
    async readActive(since) {
      return (await col()).find({ at: { $gte: since } }).toArray();
    },
    async remove(id) {
      await (await col()).deleteOne({ _id: id });
    },
    async close() {
      const c = conn;
      conn = null;
      await c?.close().catch(() => {});
    },
  };
}

export interface SharedBudget {
  /** Run one Scrape.do HTTP call inside the shared budget */
  wrap<T>(fn: () => Promise<T>): Promise<T>;
  readonly enabled: boolean;
  /** Current slots of this process (for logs/tests) */
  readonly size: number;
  /** One heartbeat now (tests) */
  sync(): Promise<void>;
  stop(): Promise<void>;
}

export interface SharedBudgetDeps {
  total: number;
  store: BudgetStore;
  id?: string;
  now?: () => number;
  logger?: Pick<Console, 'log' | 'warn'>;
  /** Start the heartbeat timer automatically on first use (off in tests) */
  autoStart?: boolean;
  /**
   * Most slots this process may take, whatever its demand (SCRAPE_DO_PROCESS_MAX_CONCURRENCY). Lets a pipeline whose
   * work saturates (grocery re-reading every store, dining) be held to e.g. 60 so the rest flows to shopping discovery.
   */
  maxShare?: number;
}

/** Per-process cap from SCRAPE_DO_PROCESS_MAX_CONCURRENCY, or undefined when unset/invalid. */
export function scrapeDoProcessMax(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const n = Math.floor(Number(env.SCRAPE_DO_PROCESS_MAX_CONCURRENCY));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function createSharedBudget(deps: SharedBudgetDeps): SharedBudget {
  const now = deps.now ?? (() => Date.now());
  const logger = deps.logger ?? console;
  const id = deps.id ?? `${os.hostname()}:${process.pid}`;
  const limiter = new ResizableLimiter(Math.min(STARTUP_SLOTS, deps.total));
  let timer: NodeJS.Timeout | null = null;
  let lastBusy = now();
  let syncing: Promise<void> | null = null;
  let lastLogged = 0;

  const cap = deps.maxShare && deps.maxShare > 0 ? Math.floor(deps.maxShare) : Infinity;
  // Demand above the cap is not reported, so the other processes are offered those slots
  const demand = () => Math.min(cap, limiter.running + limiter.waiting);

  async function syncOnce(): Promise<void> {
    const t = now();
    const want = demand();
    if (want > 0) lastBusy = t;
    try {
      if (want === 0 && t - lastBusy >= IDLE_STOP_MS) {
        // Idle: leave the budget so the others get our share, and close the connection so the process can exit
        stopTimer();
        await deps.store.remove(id).catch(() => {});
        await deps.store.close();
        return;
      }
      const docs = await deps.store.readActive(new Date(t - STALE_MS));
      const demands: Record<string, number> = { [id]: want };
      let othersRunning = 0;
      for (const d of docs) {
        if (d._id === id) continue;
        if (d.demand > 0) demands[d._id] = d.demand;
        othersRunning += Math.max(0, d.running ?? 0); // slots it holds or may use before its next heartbeat
      }
      // Never take slots another process is still using: when a process joins, the others shrink to their new share
      // only as their running requests finish, so the newcomer grows into the freed slots over the next heartbeats
      const share = Math.max(1, Math.min(allocateShares(deps.total, demands)[id], deps.total - othersRunning, cap));
      if (share !== limiter.size) {
        limiter.setCapacity(share);
        if (t - lastLogged > 60_000) {
          lastLogged = t;
          logger.log(`[scrapedo-budget] ${share}/${deps.total} slots for this process (${Object.keys(demands).length} process(es) active)`);
        }
      }
      // Report after resizing, claiming every slot we may fill before the next heartbeat, so others never count on them
      await deps.store.report(id, want, Math.max(limiter.running, Math.min(limiter.size, want)), new Date(t));
    } catch (e: any) {
      // Database unreachable: keep the current size rather than guessing
      logger.warn(`[scrapedo-budget] sync failed, keeping ${limiter.size} slots: ${e?.message ?? e}`);
    }
  }

  const sync = () => (syncing ??= syncOnce().finally(() => { syncing = null; }));

  function stopTimer() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function ensureStarted() {
    if (timer || deps.autoStart === false) return;
    lastBusy = now();
    timer = setInterval(() => { void sync(); }, HEARTBEAT_MS);
    timer.unref();
    void sync();
  }

  return {
    enabled: true,
    get size() { return limiter.size; },
    wrap(fn) {
      ensureStarted();
      return limiter.wrap(fn);
    },
    sync,
    async stop() {
      stopTimer();
      await deps.store.remove(id).catch(() => {});
      await deps.store.close();
    },
  };
}

const passThrough: SharedBudget = {
  enabled: false, size: Infinity,
  wrap: fn => fn(), sync: async () => {}, stop: async () => {},
};

let processBudget: SharedBudget | null = null;

/** The process-wide budget used by every Scrape.do client (a pass-through when SCRAPE_DO_TOTAL_CONCURRENCY is unset). */
export function getSharedScrapeDoBudget(env: NodeJS.ProcessEnv = process.env): SharedBudget {
  if (processBudget) return processBudget;
  const total = scrapeDoTotalConcurrency(env);
  if (!total || !env.MONGODB_URI?.trim()) return passThrough;
  processBudget = createSharedBudget({ total, store: mongoBudgetStore(env), maxShare: scrapeDoProcessMax(env) });
  return processBudget;
}
