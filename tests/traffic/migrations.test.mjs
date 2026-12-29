import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { migrationDatabase } from '../helpers/competition-db.mjs';
import { readWirelessClock } from '../helpers/wireless-fixtures.mjs';
import { createTrafficApp } from '../../competition/modules/traffic/index.mjs';
import './fixture.mjs';

describe('Traffic legacy record consolidation migration', () => {
  const LEGACY = 'FSK 2026 Accel';

  function seedLegacyDatabase(t) {
    const { seed, open } = migrationDatabase(t, createTrafficApp, { readWirelessClock });
    // A legacy per-record dynamic table WITHOUT invalidated/scoreboard/cones/oc
    // (those must be backfilled). rowid order must be preserved as legacy_rowid.
    seed.exec(`CREATE TABLE '${LEGACY}' (time TEXT, num INTEGER, univ TEXT, team TEXT, type TEXT, result INTEGER, detail TEXT)`);
    const ins = seed.prepare(`INSERT INTO '${LEGACY}' (time, num, univ, team, type, result, detail) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    ins.run('2026-01-01T10:00:00Z', 5, 'U5', 'T5', '가속', 45000, 'd5'); // rowid 1
    ins.run('2026-01-01T10:05:00Z', 6, 'U6', 'T6', '가속', 46000, null); // rowid 2
    // A non-record table (missing required columns) must survive untouched.
    seed.exec(`CREATE TABLE random_notes (foo TEXT)`);
    seed.prepare("INSERT INTO random_notes (foo) VALUES ('keep me')").run();
    return open;
  }

  it('absorbs the legacy table into `record` preserving rowid order, backfills columns, and drops it', t => {
    const open = seedLegacyDatabase(t);
    const migDb = open();

    const rows = migDb.prepare("SELECT legacy_rowid, num, detail, status, scoreboard, cones, oc FROM record WHERE name = ? ORDER BY legacy_rowid").all(LEGACY);
    assert.equal(rows.length, 2);
    // legacy rowid preserved and ordered
    assert.deepEqual(rows.map((r) => [r.legacy_rowid, r.num]), [[1, 5], [2, 6]]);
    assert.equal(rows[0].detail, 'd5');
    assert.equal(rows[1].detail, null);
    // backfilled defaults
    assert.deepEqual(rows.map((r) => [r.status, r.scoreboard, r.cones, r.oc]), [[null, 1, 0, 0], [null, 1, 0, 0]]);

    // visibility seeded, legacy table dropped, non-record table untouched
    assert.equal(migDb.prepare("SELECT visible FROM record_visibility WHERE name = ?").get(LEGACY).visible, 1);
    const has = (t) => !!migDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(t);
    assert.equal(has(LEGACY), false, 'legacy per-record table dropped after import');
    assert.equal(has('random_notes'), true, 'non-record table must not be migrated or dropped');
  });

  it('is idempotent — re-opening the consolidated DB does not duplicate or error', t => {
    const open = seedLegacyDatabase(t);
    const first = open();
    assert.equal(first.prepare("SELECT COUNT(*) AS c FROM record WHERE name = ?").get(LEGACY).c, 2);
    const migDb = open();
    assert.equal(first.open, false);
    assert.equal(migDb.prepare("SELECT COUNT(*) AS c FROM record WHERE name = ?").get(LEGACY).c, 2, 'no duplicate rows on re-run');
    assert.equal(migDb.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name = 'random_notes'").get().c, 1);
  });
});

describe('Traffic normalized record status migration', () => {
  it('maps invalidated to DSQ, result -1 to DNF, and preserves identity and raw time', t => {
    const { seed, open } = migrationDatabase(t, createTrafficApp, { readWirelessClock });
    seed.exec(`
      CREATE TABLE record (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        legacy_rowid INTEGER NOT NULL,
        time TEXT NOT NULL,
        num INTEGER NOT NULL,
        univ TEXT NOT NULL,
        team TEXT NOT NULL,
        type TEXT NOT NULL,
        result INTEGER NOT NULL,
        detail TEXT,
        cones INTEGER DEFAULT 0,
        oc INTEGER DEFAULT 0,
        invalidated INTEGER DEFAULT 0,
        scoreboard INTEGER DEFAULT 1
      );
      INSERT INTO record VALUES
        (7, 'FSK 2026 Legacy', 3, '2026-01-01T00:00:00Z', 1, 'U', 'T', '가속', 4321, 'raw', 0, 0, 1, 1),
        (8, 'FSK 2026 Legacy', 4, '2026-01-01T00:01:00Z', 1, 'U', 'T', '가속', -1, NULL, 0, 0, 0, 1);
    `);

    const migrated = open();
    const rows = migrated.prepare(`
      SELECT id, name, legacy_rowid, result, status, detail, scoreboard
      FROM record ORDER BY id
    `).all();
    assert.deepEqual(rows, [
      { id: 7, name: 'FSK 2026 Legacy', legacy_rowid: 3, result: 4321, status: 'DSQ', detail: 'raw', scoreboard: 1 },
      { id: 8, name: 'FSK 2026 Legacy', legacy_rowid: 4, result: null, status: 'DNF', detail: null, scoreboard: 1 },
    ]);
    assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('record') WHERE name = 'invalidated'").get().count, 0);
  });
});
