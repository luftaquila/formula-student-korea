import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import { interceptPrepare } from '../helpers/test-utils.mjs';
import { startTraffic, adminCookie } from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

describe('Traffic TeamStore query-port failure auditing', () => {
  it('returns controlled select and green-arm failures with stable team context', async (t) => {
    const created = await startTraffic({
      teamStore: { getById: () => { throw new Error('injected traffic team lookup failure'); } },
    });
    t.after(created.close);
    const isolated = created.client;
    const team = { id: 91, teamId: 91, num: 91, univ: 'Lookup U', team: 'Lookup T' };
    const select = await isolated.post('/api/wireless/select', {
      body: { event_type: '가속', team, event_name: 'Lookup Select' },
      cookie: adminCookie,
    });
    assert.equal(select.status, 500);
    assert.equal(await select.text(), '팀 기준 정보를 확인할 수 없습니다.');

    const arm = await isolated.post('/api/wireless/arm', {
      body: { event_type: '가속', action: 'start', start_tick: '1', team, event_name: 'Lookup Arm' },
      cookie: adminCookie,
    });
    assert.equal(arm.status, 500);
    assert.equal(await arm.text(), '팀 기준 정보를 확인할 수 없습니다.');

    const logs = created.db.prepare(`
      SELECT action, detail FROM logs
      WHERE level = 'warn' AND action IN ('wireless.select', 'wireless.arm')
      ORDER BY id
    `).all();
    assert.deepEqual(logs.map((row) => row.action), ['wireless.select', 'wireless.arm']);
    for (const row of logs) {
      assert.deepEqual(JSON.parse(row.detail), {
        error: 'injected traffic team lookup failure',
        phase: 'canonical_team_lookup',
        event_type: '가속',
        year: CURRENT_YEAR,
        team_id: 91,
      });
    }
  });
});

describe('Traffic mutation state preflight auditing', () => {
  it('returns controlled audited failures for every session/light consumer and event-mode lookup', async (t) => {
    const { db: rawDb, client: isolated, close } = await startTraffic();
    t.after(close);
    let failSession = false;
    let failEventMode = false;
    interceptPrepare(t, rawDb, sql => {
      if (failSession && sql.includes('FROM wireless_session ORDER BY event_type')) {
        throw new Error('injected wireless session preflight failure');
      }
      if (failEventMode && sql.includes('SELECT enabled FROM event_mode WHERE event_type = ?')) {
        throw new Error('injected event mode preflight failure');
      }
    });

    failSession = true;
    const requests = [
      () => isolated.post('/api/wireless/arm', {
        body: { event_type: '가속', action: 'stop' }, cookie: adminCookie,
      }),
      () => isolated.post('/api/wireless/select', {
        body: { event_type: '가속', team: null, event_name: null }, cookie: adminCookie,
      }),
      () => isolated.post('/api/wireless/status', {
        body: { event_type: '가속', status: 'DNF' }, cookie: adminCookie,
      }),
      () => isolated.post('/api/wireless/lease/가속', { cookie: adminCookie }),
      () => isolated.delete('/api/wireless/lease/가속', { cookie: adminCookie }),
    ];
    const responses = [];
    for (const request of requests) responses.push(await request());
    assert.deepEqual(responses.map((response) => response.status), [500, 500, 500, 500, 500]);
    for (const response of responses) assert.match(await response.text(), /상태를 확인할 수 없습니다/);

    failSession = false;
    failEventMode = true;
    const eventMode = await isolated.put('/api/event-modes/가속', { cookie: adminCookie });
    assert.equal(eventMode.status, 500);
    assert.equal(await eventMode.text(), '경기 모드 상태를 확인할 수 없습니다.');
    failEventMode = false;

    const warnings = rawDb.prepare(`
      SELECT action, target, detail FROM logs
      WHERE level = 'warn' AND action IN (
        'wireless.arm', 'wireless.select', 'wireless.status', 'wireless.lease',
        'event_mode.toggle'
      ) ORDER BY id
    `).all();
    assert.deepEqual(warnings.map((row) => row.action), [
      'wireless.arm', 'wireless.select', 'wireless.status',
      'wireless.lease', 'wireless.lease', 'event_mode.toggle',
    ]);
    for (const row of warnings) {
      const detail = JSON.parse(row.detail);
      assert.equal(detail.phase, 'mutation_preflight');
      assert.equal(row.target, '가속');
      assert.match(detail.error, /injected (wireless session|event mode) preflight failure/);
      assert.equal(typeof detail.operation, 'string');
    }
  });
});

describe('Traffic record and background mutation auditing', () => {
  it('audits record preflight rejections and throwing lookups', async (t) => {
    const { db: rawDb, client: isolated, close } = await startTraffic();
    t.after(close);
    const activeName = `FSK ${CURRENT_YEAR} Audit Active`;
    const inactiveName = `FSK ${CURRENT_YEAR} Audit Inactive`;
    rawDb.exec(`
      CREATE TABLE competition_team (
        id INTEGER PRIMARY KEY,
        year INTEGER NOT NULL,
        num INTEGER NOT NULL,
        active INTEGER NOT NULL
      );
      INSERT INTO competition_team (id, year, num, active) VALUES
        (1, ${CURRENT_YEAR}, 1, 1),
        (2, ${CURRENT_YEAR}, 2, 0);
    `);
    let failRecordLookup = false;
    interceptPrepare(t, rawDb, sql => {
      if (failRecordLookup && sql.includes('SELECT 1 FROM record WHERE name = ? LIMIT 1')) {
        throw new Error('injected traffic record lookup failure');
      }
    });

    const create = await isolated.post('/api/records', {
      body: {
        name: 'Audit Active',
        data: {
          time: '2026-01-01T00:00:00.000Z',
          type: '가속',
          entry: { num: 1, univ: 'Active U', team: 'Active T' },
          result: 1000,
        },
      },
      cookie: adminCookie,
    });
    assert.equal(create.status, 201, await create.text());
    rawDb.prepare(`
      INSERT INTO record (name, legacy_rowid, time, num, univ, team, type, result)
      VALUES (?, 1, '2026-01-01T00:00:00.000Z', 2, 'Inactive U', 'Inactive T', '가속', 1000)
    `).run(inactiveName);

    const missingTable = await isolated.patch(`/api/records/${encodeURIComponent(`FSK ${CURRENT_YEAR} Missing`)}/1`, {
      body: { field: 'detail', value: 'x' }, cookie: adminCookie,
    });
    const missingRow = await isolated.patch(`/api/records/${encodeURIComponent(activeName)}/999`, {
      body: { field: 'detail', value: 'x' }, cookie: adminCookie,
    });
    const inactive = await isolated.patch(`/api/records/${encodeURIComponent(inactiveName)}/1`, {
      body: { field: 'detail', value: 'x' }, cookie: adminCookie,
    });
    const missingDelete = await isolated.delete('/api/records/MissingDelete', { cookie: adminCookie });
    const missingVisibility = await isolated.put('/api/records/MissingVisibility/visibility', { cookie: adminCookie });
    assert.deepEqual(
      [missingTable.status, missingRow.status, inactive.status, missingDelete.status, missingVisibility.status],
      [404, 404, 409, 404, 404],
    );

    failRecordLookup = true;
    const failedLookup = await isolated.patch(`/api/records/${encodeURIComponent(activeName)}/1`, {
      body: { field: 'detail', value: 'x' }, cookie: adminCookie,
    });
    assert.equal(failedLookup.status, 500);
    assert.equal(await failedLookup.text(), '기록 정보를 확인할 수 없습니다.');
    failRecordLookup = false;

    const warnings = rawDb.prepare(`
      SELECT action, actor_email, detail FROM logs
      WHERE level = 'warn' AND action IN ('record.update', 'record.delete', 'record.visibility')
      ORDER BY id
    `).all();
    assert.deepEqual(warnings.map((row) => row.action), [
      'record.update', 'record.update', 'record.update',
      'record.delete', 'record.visibility', 'record.update',
    ]);
    assert.ok(warnings.every((row) => row.actor_email === 'admin@test.com'));
    const details = warnings.map((row) => JSON.parse(row.detail));
    assert.deepEqual(details.slice(0, 5).map((detail) => detail.reason_code), [
      'record_not_found', 'record_row_not_found', 'inactive_or_missing_team',
      'record_not_found', 'record_not_found',
    ]);
    assert.equal(details[5].error, 'injected traffic record lookup failure');
    assert.equal(details[5].phase, 'record_preflight');
  });

  it('audits lease expiry and event retention successes through exported callbacks', async (t) => {
    const { service: created, close } = await startTraffic();
    t.after(close);
    created.db.prepare(`
      UPDATE wireless_session
      SET controller = 'expired@test.invalid#tab', lease_expires_at = '2000-01-01T00:00:00.000Z'
      WHERE event_type = '가속'
    `).run();
    const lease = created.runLeaseWatch();
    assert.equal(lease.expired, 1);
    const leaseLog = created.db.prepare(`
      SELECT actor_email, detail FROM logs
      WHERE action = 'wireless.lease.expire' AND target = '가속'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.equal(leaseLog.actor_email, 'system');
    assert.deepEqual(JSON.parse(leaseLog.detail), {
      event_type: '가속',
      before: {
        controller: 'expired@test.invalid#tab',
        lease_expires_at: '2000-01-01T00:00:00.000Z',
      },
      after: { controller: null, lease_expires_at: null },
    });

    const insert = created.db.prepare(`
      INSERT INTO wireless_event (id, node_id, master_tick, ev_seq) VALUES (?, ?, ?, ?)
    `);
    for (const id of [1, 2, 500001, 500002]) insert.run(id, `retention-${id}`, String(id), id % 65536);
    const retention = created.runEventRetention();
    assert.deepEqual(retention, { skipped: false, removed: 2, cutoff: 2 });
    assert.deepEqual(
      created.db.prepare('SELECT id FROM wireless_event ORDER BY id').all().map((row) => row.id),
      [500001, 500002],
    );
    const retentionLog = created.db.prepare(`
      SELECT actor_email, detail FROM logs
      WHERE action = 'wireless.event.retention' AND level = 'info'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.equal(retentionLog.actor_email, 'system');
    assert.deepEqual(JSON.parse(retentionLog.detail), {
      cutoff_id: 2,
      removed: 2,
      retained_limit: 500000,
    });
  });
});
