/** node --require: local mode (local-guard.ts) before anything else is loaded. Used by npm run local and crawl:local-test. */
import * as path from 'path';
import { activateLocalMode } from './local-guard';

try {
  activateLocalMode(process.env.LOCAL_ENV_FILE || path.join(__dirname, '..', '..', '.env.local'), __filename);
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.message : e}\n`);
  process.exit(2);
}
