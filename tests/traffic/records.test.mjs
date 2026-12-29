import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp } from '../helpers/test-utils.mjs';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import { startTraffic, createRecord, adminCookie } from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

const fixture = useTestApp(startTraffic, { perTest: true });
let client, db;
beforeEach(() => { ({ client, db } = fixture); });

describe('POST /api/records', () => {
  it('creates a record with a competition year prefix', async () => {
    await createRecord(client, '가속 1차');
  });

  it('validates record data (missing fields → 400)', async () => {
    const res = await client.post('/api/records', {
      body: {
        name: '가속 2차',
        data: {
          time: '2026-01-01T10:00:00',
          type: '가속',
          // missing entry and result
        },
      },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('validates entry data (missing num → 400)', async () => {
    const res = await client.post('/api/records', {
      body: {
        name: '가속 2차',
        data: {
          time: '2026-01-01T10:00:00',
          type: '가속',
          entry: { univ: '서울대', team: '팀A' },
          result: 50000,
        },
      },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('validates result is integer (400)', async () => {
    const res = await client.post('/api/records', {
      body: {
        name: '가속 2차',
        data: {
          time: '2026-01-01T10:00:00',
          type: '가속',
          entry: { num: 1, univ: '서울대', team: '팀A' },
          result: 50.5,
        },
      },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects invalid record name (400)', async () => {
    const res = await client.post('/api/records', {
      body: {
        name: '',
        data: {
          time: '2026-01-01T10:00:00',
          type: '가속',
          entry: { num: 1, univ: '서울대', team: '팀A' },
          result: 50000,
        },
      },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });
});

describe('GET /api/records/year/:year', () => {
  beforeEach(() => createRecord(client, '연도별 기록'));

  it('returns visible records for the requested competition year', async () => {
    const year = currentCompetitionYear();
    const response = await client.get(`/api/records/year/${year}`, { cookie: adminCookie });
    assert.equal(response.status, 200);
    const tables = await response.json();
    assert.ok(tables.some((table) => table.name === `FSK ${year} 연도별 기록`));
  });
});

describe('GET /api/records (after creation)', () => {
  beforeEach(() => createRecord(client, '목록 기록'));

  it('includes the created table', async () => {
    const res = await client.get('/api/records', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    const tableName = `FSK ${CURRENT_YEAR} 목록 기록`;
    assert.ok(data.includes(tableName));
  });
});

describe('GET /api/records/:name (existing)', () => {
  beforeEach(() => createRecord(client, '기존 기록'));

  it('returns records from created table', async () => {
    const tableName = `FSK ${CURRENT_YEAR} 기존 기록`;
    const res = await client.get(`/api/records/${encodeURIComponent(tableName)}`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 1);
    assert.equal(data[0].num, 1);
    assert.equal(data[0].univ, '서울대');
    assert.equal(data[0].team, '팀A');
    assert.equal(data[0].type, '가속');
    assert.equal(data[0].result, 50000);
    assert.equal(data[0].status, null);
    assert.equal(data[0].scoreboard, 1);
  });
});

describe('PATCH /api/records/:name/:rowid', () => {
  beforeEach(() => createRecord(client, '수정 기록'));

  const tableName = `FSK ${CURRENT_YEAR} 수정 기록`;

  async function disqualify() {
    const res = await client.patch(`/api/records/${encodeURIComponent(tableName)}/1`, {
      body: { field: 'status', value: 'DSQ' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.status, 'DSQ');
    assert.equal(data.scoreboard, 1);
  }

  it('sets DSQ while keeping scoreboard visibility independent', async () => {
    await disqualify();
    const audit = db.prepare(`
      SELECT detail FROM logs
      WHERE action = 'record.update' AND target = ? ORDER BY id DESC LIMIT 1
    `).get(tableName);
    assert.deepEqual(JSON.parse(audit.detail).before, { result: 50000, status: null });
    assert.deepEqual(JSON.parse(audit.detail).after, { result: 50000, status: 'DSQ' });
  });

  it('restores a timed record to normal without changing scoreboard visibility', async () => {
    await disqualify();
    const res = await client.patch(`/api/records/${encodeURIComponent(tableName)}/1`, {
      body: { field: 'status', value: null },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.status, null);
    assert.equal(data.scoreboard, 1);
  });

  it('toggles scoreboard', async () => {
    const res = await client.patch(`/api/records/${encodeURIComponent(tableName)}/1`, {
      body: { field: 'scoreboard' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.scoreboard, 0);
  });

  it('updates detail', async () => {
    const res = await client.patch(`/api/records/${encodeURIComponent(tableName)}/1`, {
      body: { field: 'detail', value: 'test detail' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.detail, 'test detail');
  });

  it('updates cones', async () => {
    const res = await client.patch(`/api/records/${encodeURIComponent(tableName)}/1`, {
      body: { field: 'cones', value: 3 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.cones, 3);
  });

  it('updates oc', async () => {
    const res = await client.patch(`/api/records/${encodeURIComponent(tableName)}/1`, {
      body: { field: 'oc', value: 2 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.oc, 2);
  });

  it('rejects invalid field (400)', async () => {
    const res = await client.patch(`/api/records/${encodeURIComponent(tableName)}/1`, {
      body: { field: 'badfield' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('returns 404 for non-existent table', async () => {
    const res = await client.patch(`/api/records/${encodeURIComponent(`FSK ${CURRENT_YEAR} NoSuchTable`)}/1`, {
      body: { field: 'status', value: 'DNF' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 404);
  });

  it('returns 404 for non-existent rowid', async () => {
    const res = await client.patch(`/api/records/${encodeURIComponent(tableName)}/9999`, {
      body: { field: 'status', value: 'DNF' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 404);
  });

  it('clamps negative cones value to 0', async () => {
    const res = await client.patch(`/api/records/${encodeURIComponent(tableName)}/1`, {
      cookie: adminCookie,
      body: { field: 'cones', value: -5 },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.cones, 0, 'negative cones should be clamped to 0');
  });

  it('clamps negative oc value to 0', async () => {
    const res = await client.patch(`/api/records/${encodeURIComponent(tableName)}/1`, {
      cookie: adminCookie,
      body: { field: 'oc', value: -3 },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.oc, 0, 'negative oc should be clamped to 0');
  });
});

describe('explicit record statuses and status-only cancellation', () => {
  const shortName = '판정 모델';
  const tableName = `FSK ${CURRENT_YEAR} ${shortName}`;
  const entry = { num: 21, univ: '상태대', team: '상태팀' };

  async function createStatusRecords() {
    for (const [status, result] of [['DNS', null], ['DNF', 12_345], ['DSQ', null]]) {
      const response = await client.post('/api/records', {
        cookie: adminCookie,
        body: { name: shortName, data: { time: '2026-01-02T00:00:00Z', type: '가속', entry, result, status } },
      });
      assert.equal(response.status, 201, await response.clone().text());
    }
  }

  it('stores DNS/DNF/DSQ independently from an optional measured time', async () => {
    await createStatusRecords();
    const rows = await (await client.get(`/api/records/${encodeURIComponent(tableName)}`, { cookie: adminCookie })).json();
    assert.deepEqual(rows.map(({ status, result, scoreboard }) => ({ status, result, scoreboard })), [
      { status: 'DNS', result: null, scoreboard: 1 },
      { status: 'DNF', result: 12_345, scoreboard: 1 },
      { status: 'DSQ', result: null, scoreboard: 1 },
    ]);
  });

  it('rejects unknown statuses and a normal row without measured time', async () => {
    for (const status of ['RET', null]) {
      const response = await client.post('/api/records', {
        cookie: adminCookie,
        body: { name: shortName, data: { time: '2026-01-02T00:00:00Z', type: '가속', entry, result: null, status } },
      });
      assert.equal(response.status, 400);
    }
  });

  it('deletes only untimed status rows and audits the full deleted row', async () => {
    await createStatusRecords();
    const rows = await (await client.get(`/api/records/${encodeURIComponent(tableName)}`, { cookie: adminCookie })).json();
    const timed = rows.find((row) => row.result != null);
    const untimed = rows.find((row) => row.status === 'DNS');
    const rejected = await client.delete(`/api/records/${encodeURIComponent(tableName)}/${timed.rowid}`, { cookie: adminCookie });
    assert.equal(rejected.status, 409);
    const removed = await client.delete(`/api/records/${encodeURIComponent(tableName)}/${untimed.rowid}`, { cookie: adminCookie });
    assert.equal(removed.status, 200);
    const audit = db.prepare("SELECT detail FROM logs WHERE action = 'record.row_delete' AND target = ? ORDER BY id DESC LIMIT 1").get(tableName);
    assert.equal(JSON.parse(audit.detail).before.status, 'DNS');
    assert.equal(JSON.parse(audit.detail).before.result, null);
  });
});

describe('GET /api/records/visibility', () => {
  it('returns visibility map', async () => {
    const res = await client.get('/api/records/visibility', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(typeof data, 'object');
  });
});

describe('PUT /api/records/:name/visibility', () => {
  beforeEach(() => createRecord(client, '공개 기록'));

  const tableName = `FSK ${CURRENT_YEAR} 공개 기록`;

  async function hideRecord() {
    const res = await client.put(`/api/records/${encodeURIComponent(tableName)}/visibility`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.name, tableName);
    assert.equal(data.visible, 0);
  }

  it('toggles visibility off', async () => {
    await hideRecord();
  });

  it('reflects in visibility map', async () => {
    await hideRecord();
    const res = await client.get('/api/records/visibility', { cookie: adminCookie });
    const data = await res.json();
    assert.equal(data[tableName], false);
  });

  it('toggles visibility back on', async () => {
    await hideRecord();
    const res = await client.put(`/api/records/${encodeURIComponent(tableName)}/visibility`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.visible, 1);
  });

  it('returns 404 for non-existent table', async () => {
    const res = await client.put(`/api/records/${encodeURIComponent('NoSuchTable')}/visibility`, { cookie: adminCookie });
    assert.equal(res.status, 404);
  });
});

describe('DELETE /api/records/:name', () => {
  beforeEach(() => createRecord(client, '삭제 기록'));

  it('deletes table', async () => {
    const tableName = `FSK ${CURRENT_YEAR} 삭제 기록`;
    const res = await client.delete(`/api/records/${encodeURIComponent(tableName)}`, { cookie: adminCookie });
    assert.equal(res.status, 200);

    // Verify it's gone
    const listRes = await client.get('/api/records', { cookie: adminCookie });
    const data = await listRes.json();
    assert.ok(!data.includes(tableName));
  });

  it('returns 404 for non-existent table', async () => {
    const res = await client.delete(`/api/records/${encodeURIComponent('NoSuchTable')}`, { cookie: adminCookie });
    assert.equal(res.status, 404);
  });
});
