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

export function isApiKeyEnforced(): boolean {
  return !!expectedKey();
}

/**
 * Without SCRAPER_API_KEY nobody gets in: these routes spend scraping credits and show logs. SCRAPER_ALLOW_NO_KEY=true
 * opens them on a machine nobody else can reach (local development).
 */
export function isOpenWithoutKey(): boolean {
  return !expectedKey() && process.env.SCRAPER_ALLOW_NO_KEY?.trim() === 'true';
}

export function requireScraperApiKey(req: Request, res: Response, next: NextFunction): void {
  if (isOpenWithoutKey()) return next();
  const expected = expectedKey();
  if (!expected) {
    res.status(503).json({ error: 'SCRAPER_API_KEY is not set on the scraper service' });
    return;
  }
  const provided = req.header(SCRAPER_API_KEY_HEADER);
  if (!provided || !safeEqual(provided, expected)) {
    res.status(401).json({ error: 'Invalid or missing API key' });
    return;
  }
  next();
}

// Browsers cannot set headers on a WebSocket handshake, so `?key=` is accepted as well
export function isAuthorizedUpgrade(req: http.IncomingMessage): boolean {
  if (isOpenWithoutKey()) return true;
  const expected = expectedKey();
  if (!expected) return false;
  const header = req.headers[SCRAPER_API_KEY_HEADER];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  const fromQuery = new URL(req.url ?? '/', 'http://localhost').searchParams.get('key') ?? undefined;
  const provided = fromHeader ?? fromQuery;
  return !!provided && safeEqual(provided, expected);
}
