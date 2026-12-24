/** Runs `fn`, again after each wait in `waitsMs` when it fails; the last error is thrown. */
export async function withRetries<T>(
  fn: () => Promise<T>,
  waitsMs: number[],
  onRetry: (error: unknown, waitMs: number) => void = () => {},
  sleep: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms)),
): Promise<T> {
  for (const wait of waitsMs) {
    try {
      return await fn();
    } catch (e) {
      onRetry(e, wait);
      await sleep(wait);
    }
  }
  return fn();
}
