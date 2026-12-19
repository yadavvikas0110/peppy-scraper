/** Runs `fn` over `items`, at most `limit` at a time, until done or `fn` returns false (then no new item starts). */
export async function forEachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<boolean>): Promise<void> {
  let next = 0;
  let go = true;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (go && next < items.length) if (!(await fn(items[next++]))) go = false;
  }));
}
