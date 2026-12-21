/// <reference types="node" />
/** A process of its own, started by the tests. db-guard has blanked every real setting; the test's own come in CHILD_ENV. */
import { closeSharedCrawl, sharedPageFetcher, startSharedCrawl, withJobLock } from '../../../src/shared/crawl/page-fetcher';
import { worker } from './helpers';

Object.assign(process.env, JSON.parse(process.env.CHILD_ENV!));
const { MODE, REDIS_URL, URLS, SITE } = process.env;
const say = (s: string) => new Promise<void>(r => { process.stdout.write(`${s}\n`, () => r()); });

void (async () => {
  switch (MODE) {
    case 'hold': { // takes a slot and a lock, then waits to be killed
      const c = worker(REDIS_URL!, { concurrency: 1 });
      await c.acquire('amazon');
      await c.lock('grocery', ['lulu']);
      await say('holding');
      setInterval(() => {}, 1000);
      break;
    }
    case 'fetch': { // the pipelines' own entry point, many pages at once
      startSharedCrawl();
      const urls = URLS!.split(' ');
      const results = await Promise.all(urls.map(u => sharedPageFetcher().fetch(`${SITE}${u}`, { kind: 'product', platform: u.split('/')[1] }).then(() => 'ok', e => `${e.name}: ${e.message}`)));
      await closeSharedCrawl();
      await say(JSON.stringify(results));
      break; // must end by itself: nothing may keep the process alive
    }
    case 'job': {
      const ran = await withJobLock('nightly-pipeline', ['all'], () => {}, async () => { await say('running'); await new Promise(r => setTimeout(r, 1200)); return true; });
      await closeSharedCrawl();
      await say(ran ? 'ran' : 'skipped');
    }
  }
})();
