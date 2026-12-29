import { createRequire } from 'node:module';
import { cleanup, tmpDbPath, TRUST_JWT } from './test-utils.mjs';

const require = createRequire(new URL('../../competition/package.json', import.meta.url));
const Database = require('better-sqlite3');

// Write a legacy schema directly, then open the same file through the real
// module factory. Reopening must release the previous app before migrating.
export function migrationDatabase(t, factory, options = {}, stop) {
  const dbPath = tmpDbPath();
  const seed = new Database(dbPath);
  let service;
  function close() {
    if (seed.open) seed.close();
    if (!service) return;
    try {
      service.closeSse?.();
      stop?.(service);
    } finally {
      if (service.db.open) service.db.close();
      service = undefined;
    }
  }
  t.after(() => {
    try { close(); } finally { cleanup(dbPath); }
  });

  function open() {
    close();
    service = factory({ dbPath, validateUser: TRUST_JWT, ...options });
    return service.db;
  }
  return { seed, open };
}
