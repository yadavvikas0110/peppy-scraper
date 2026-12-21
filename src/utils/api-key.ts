import { timingSafeEqual } from 'crypto';
import * as http from 'http';
import { NextFunction, Request, Response } from 'express';

export const SCRAPER_API_KEY_HEADER = 'x-api-key';

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function expectedKey(): string | undefined {
  return process.env.SCRAPER_API_KEY?.trim() || undefined;
}

/**
 * enforced: SCRAPER_API_KEY is set, callers must send it.
 * open:     local development only — no key, NODE_ENV=development and SCRAPER_ALLOW_UNAUTHENTICATED=true.
 * blocked:  no key and no valid opt-out; protected routes answer 503 (same as the dining service).
 *
 * The opt-out needs NODE_ENV to be exactly "development": a server that never sets NODE_ENV stays blocked.
 */
export type ApiKeyMode = 'enforced' | 'open' | 'blocked';

export function apiKeyMode(env: NodeJS.ProcessEnv = process.env): ApiKeyMode {
  if (env.SCRAPER_API_KEY?.trim()) return 'enforced';
  return env.NODE_ENV === 'development' && env.SCRAPER_ALLOW_UNAUTHENTICATED === 'true' ? 'open' : 'blocked';
}

/** Without a key the service may only be reached from this machine; undefined = all interfaces. */
export function apiListenHost(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return apiKeyMode(env) === 'open' ? '127.0.0.1' : undefined;
}

type Denial = { status: 401 | 503; error: string };

/** null = allowed. Messages never contain the expected or the provided key. */
function checkKey(provided: string | undefined): Denial | null {
  const mode = apiKeyMode();
  if (mode === 'open') return null;
  const expected = expectedKey();
  if (mode === 'blocked' || !expected) return { status: 503, error: 'Scraper API key is not configured' };
  if (!provided || !safeEqual(provided, expected)) return { status: 401, error: 'Invalid or missing API key' };
  return null;
}

export function requireScraperApiKey(req: Request, res: Response, next: NextFunction): void {
  const denied = checkKey(req.header(SCRAPER_API_KEY_HEADER));
  if (denied) {
    res.status(denied.status).json({ error: denied.error });
    return;
  }
  next();
}

// Browsers cannot set headers on a WebSocket handshake, so `?key=` is accepted as well
export function checkUpgrade(req: http.IncomingMessage): Denial | null {
  const header = req.headers[SCRAPER_API_KEY_HEADER];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  const fromQuery = new URL(req.url ?? '/', 'http://localhost').searchParams.get('key') ?? undefined;
  return checkKey(fromHeader ?? fromQuery);
}
