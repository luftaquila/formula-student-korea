import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { migrationDatabase } from '../helpers/competition-db.mjs';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import { TRUST_JWT } from '../helpers/test-utils.mjs';
import { createQueueApp } from '../../competition/modules/queue/index.mjs';
import { stopQueue } from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();
const queueDatabase = t => migrationDatabase(t, createQueueApp, {}, stopQueue);

describe('Queue legacy → normalized migration', () => {
  const yr = CURRENT_YEAR;

  function seedLegacyDatabase(t) {
    const { seed, open } = queueDatabase(t);
    // legacy inspection meta WITH the removed `length` cache column
    seed.exec(`CREATE TABLE inspection (type TEXT PRIMARY KEY, name TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE, length INTEGER NOT NULL DEFAULT 0)`);
    seed.prepare("INSERT INTO inspection (type, name, active, length) VALUES (?, ?, ?, ?)").run('battery', '축전지', 1, 7);
    seed.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings VALUES ('sms', 'TRUE');
      INSERT INTO settings VALUES ('sms_rank', '8');
      INSERT INTO settings VALUES ('cancel_penalty', '6');
    `);
    // legacy `current` (no year column); inspection is a comma list incl. an invalid type
    seed.exec(`CREATE TABLE current (num INTEGER PRIMARY KEY, phone TEXT, inspection TEXT)`);
    seed.prepare("INSERT INTO current (num, phone, inspection) VALUES (?, ?, ?)").run(1, '01011112222', 'battery,braking,bogus');
    // legacy per-inspection queue table
    seed.exec(`CREATE TABLE battery (num INTEGER PRIMARY KEY, phone TEXT, timestamp INTEGER)`);
    seed.prepare("INSERT INTO battery (num, phone, timestamp) VALUES (?, ?, ?)").run(10, '01099998888', 1000);
    seed.prepare("INSERT INTO battery (num, phone, timestamp) VALUES (?, ?, ?)").run(11, '01077776666', 2000);
    // legacy inspection_history with a NON-year-scoped PK
    seed.exec(`CREATE TABLE inspection_history (num INTEGER NOT NULL, inspection TEXT NOT NULL, timestamp INTEGER NOT NULL, PRIMARY KEY (num, inspection))`);
    seed.prepare("INSERT INTO inspection_history (num, inspection, timestamp) VALUES (?, ?, ?)").run(5, 'braking', 1234);
    // 현재 운영 스키마에는 year가 있지만 순번 복구용 컬럼은 없는 상태
    seed.exec(`CREATE TABLE cancel_penalty (
      num INTEGER NOT NULL,
      inspection TEXT NOT NULL,
      year INTEGER NOT NULL,
      until INTEGER NOT NULL,
      PRIMARY KEY (num, inspection, year)
    )`);
    seed.prepare("INSERT INTO cancel_penalty (num, inspection, year, until) VALUES (?, ?, ?, ?)")
      .run(5, 'braking', yr, Date.now() + 60000);
    return open;
  }

  it('migrates legacy current/per-inspection/history into normalized tables and drops legacy tables', t => {
    const open = seedLegacyDatabase(t);
    const migDb = open();

    // current → current_inspection: comma list split, invalid type dropped, default year applied
    const ci = migDb.prepare("SELECT inspection FROM current_inspection WHERE num = 1 AND year = ? ORDER BY inspection").all(yr).map((r) => r.inspection);
    assert.deepEqual(ci, ['battery', 'braking'], 'comma list split; bogus type filtered out');

    // per-inspection `battery` table → inspection_queue
    const iq = migDb.prepare("SELECT num FROM inspection_queue WHERE inspection = 'battery' AND year = ? ORDER BY num").all(yr).map((r) => r.num);
    assert.deepEqual(iq, [10, 11]);

    // `length` cache column removed from inspection meta
    const insCols = migDb.prepare("PRAGMA table_info(inspection)").all().map((c) => c.name);
    assert.ok(!insCols.includes('length'), 'length cache column removed');
    assert.deepEqual(Object.fromEntries(migDb.prepare(`
      SELECT key, value FROM settings WHERE key LIKE 'inspection:battery:%' ORDER BY key
    `).all().map(({ key, value }) => [key.slice('inspection:battery:'.length), value])), {
      cancel_penalty: '6',
      sms: 'TRUE',
      sms_rank: '8',
    }, 'legacy global settings become every inspection\'s initial settings');

    // inspection_history PK is now year-scoped and the legacy row survived
    const pk = migDb.prepare("PRAGMA table_info(inspection_history)").all().filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    assert.deepEqual(pk, ['num', 'inspection', 'year', 'timestamp']);
    assert.equal(migDb.prepare("SELECT COUNT(*) AS c FROM inspection_history WHERE num = 5 AND year = ?").get(yr).c, 1);

    // 기존 페널티 행은 유지하고 복구용 nullable 컬럼을 추가한다.
    const penaltyCols = migDb.prepare("PRAGMA table_info(cancel_penalty)").all().map((c) => c.name);
    assert.ok(penaltyCols.includes('phone'));
    assert.ok(penaltyCols.includes('queue_timestamp'));
    const legacyPenalty = migDb.prepare("SELECT phone, queue_timestamp FROM cancel_penalty WHERE num = 5 AND year = ?").get(yr);
    assert.deepEqual(legacyPenalty, { phone: null, queue_timestamp: null });

    // legacy tables consumed
    const has = (t) => !!migDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(t);
    assert.equal(has('current'), false, 'legacy current consumed');
    assert.equal(has('battery'), false, 'legacy per-inspection table dropped');
    assert.equal(has('settings'), true, 'rollback-compatible settings table retained');

    assert.equal(has('current_legacy'), false, 'legacy current compatibility table is not retained');
  });

  it('is idempotent — re-opening the migrated DB makes no further changes and does not error', t => {
    const open = seedLegacyDatabase(t);
    let migDb = open();
    migDb.prepare("UPDATE settings SET value = '4' WHERE key = 'inspection:battery:cancel_penalty'").run();
    migDb.prepare("UPDATE settings SET value = '10' WHERE key = 'cancel_penalty'").run();
    migDb = open();
    assert.equal(migDb.prepare("SELECT COUNT(*) AS c FROM current_inspection WHERE num = 1").get().c, 2);
    assert.equal(migDb.prepare("SELECT COUNT(*) AS c FROM inspection_queue WHERE inspection = 'battery'").get().c, 2);
    assert.equal(migDb.prepare("SELECT COUNT(*) AS c FROM inspection_history WHERE num = 5").get().c, 1);
    assert.equal(
      migDb.prepare("SELECT value FROM settings WHERE key = 'inspection:battery:cancel_penalty'").get().value,
      '4',
    );
    assert.ok(migDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get());
  });

  it('converges an interrupted preview schema to rollback-compatible settings rows', t => {
    const { seed, open } = queueDatabase(t);
    seed.exec(`
      CREATE TABLE inspection (
        type TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        ignore_priority BOOLEAN NOT NULL DEFAULT FALSE,
        ignore_reinspection BOOLEAN NOT NULL DEFAULT FALSE,
        hidden_from_register BOOLEAN NOT NULL DEFAULT FALSE,
        sms BOOLEAN NOT NULL DEFAULT FALSE CHECK(sms IN (0, 1)),
        sms_rank INTEGER NOT NULL DEFAULT 3 CHECK(sms_rank BETWEEN 1 AND 10),
        cancel_penalty INTEGER NOT NULL DEFAULT 10 CHECK(cancel_penalty BETWEEN 0 AND 60)
      );
      INSERT INTO inspection
        (type, name, sms, sms_rank, cancel_penalty)
      VALUES ('battery', '축전지', TRUE, 8, 6);
    `);

    const migrated = open();
    assert.deepEqual(
      migrated.prepare("PRAGMA table_info(inspection)").all().map(({ name }) => name),
      ['type', 'name', 'active', 'ignore_priority', 'ignore_reinspection', 'hidden_from_register'],
    );
    assert.deepEqual(Object.fromEntries(migrated.prepare(`
      SELECT key, value FROM settings
      WHERE key LIKE 'inspection:battery:%'
      ORDER BY key
    `).all().map(({ key, value }) => [key.slice('inspection:battery:'.length), value])), {
      cancel_penalty: '6',
      sms: 'TRUE',
      sms_rank: '8',
    });
    const normalizedSql = migrated.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inspection'",
    ).get().sql;
    assert.doesNotMatch(normalizedSql, /sms|cancel_penalty/);

    const reopened = open();
    assert.equal(
      reopened.prepare("SELECT value FROM settings WHERE key = 'inspection:battery:cancel_penalty'").get().value,
      '6',
    );
    assert.equal(reopened.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inspection'",
    ).get().sql, normalizedSql);
  });

  it('removes an old compatibility table even when the original current table is already absent', t => {
    const { seed, open } = queueDatabase(t);
    seed.exec(`
      CREATE TABLE current_legacy (
        num INTEGER PRIMARY KEY,
        phone TEXT NOT NULL,
        inspection TEXT NOT NULL
      );
      INSERT INTO current_legacy VALUES (7, '01000000000', 'removed-inspection');
    `);

    const migrated = open();
    assert.equal(
      migrated.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'current_legacy'").get(),
      undefined,
    );
  });

  it('fails closed instead of dropping a malformed compatibility table', t => {
    const { seed: injected } = queueDatabase(t);
    injected.exec(`
      CREATE TABLE current (num INTEGER PRIMARY KEY, phone TEXT, inspection TEXT);
      INSERT INTO current VALUES (7, '01000000000', 'battery');
      CREATE TABLE current_legacy (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
      INSERT INTO current_legacy VALUES (1, 'must survive');
    `);

    assert.throws(
      () => createQueueApp({ db: injected, validateUser: TRUST_JWT }),
      /unsupported Queue current_legacy schema: columns=id,payload primaryKey=id/,
    );
    assert.equal(
      injected.prepare("SELECT payload FROM current_legacy WHERE id = 1").get().payload,
      'must survive',
    );
    assert.deepEqual(
      injected.prepare("SELECT num, phone, inspection FROM current WHERE num = 7").get(),
      { num: 7, phone: '01000000000', inspection: 'battery' },
    );
  });
});
