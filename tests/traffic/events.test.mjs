import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTraffic, openTrafficEvents, createRecord, adminCookie } from './fixture.mjs';

let fixture, baseUrl, client;

before(async () => {
  fixture = await startTraffic();
  ({ baseUrl, client } = fixture);
});

after(() => fixture?.close());

describe('SSE broadcast payloads', () => {
  it('shares serial live attempts with current and reconnecting scoreboards', async (t) => {
    const sse = await openTrafficEvents(t, baseUrl);

    const pendingStart = sse.nextEvent(
      'live-attempt',
      (data) => data.active && data.attempt_id === 'serial-attempt-1',
    );
    const start = await client.post('/api/live-attempts', {
      body: {
        action: 'start',
        event_type: '가속',
        attempt_id: 'serial-attempt-1',
        event_name: '다이나믹',
        team: { num: 5, univ: 'SSE대학교', team: 'SSE팀' },
      },
      cookie: adminCookie,
    });
    assert.equal(start.status, 201);
    const started = await start.json();
    assert.equal(started.active, true);
    assert.equal(started.elapsed_ms, 0);

    const liveEvent = await pendingStart;
    assert.equal(liveEvent.data.team.num, 5);

    const reconnect = await openTrafficEvents(t, baseUrl);
    const { init } = reconnect;
    assert.ok(init.data.liveAttempts.some((attempt) => attempt.attempt_id === 'serial-attempt-1'));

    const pendingStop = sse.nextEvent(
      'live-attempt',
      (data) => !data.active && data.attempt_id === 'serial-attempt-1',
    );
    const stop = await client.post('/api/live-attempts', {
      body: { action: 'stop', event_type: '가속', attempt_id: 'serial-attempt-1' },
      cookie: adminCookie,
    });
    assert.equal(stop.status, 200);
    assert.deepEqual(await stop.json(), { cleared: true });
    await pendingStop;

  });

  it('expires an abandoned serial live attempt', async (t) => {
    const sse = await openTrafficEvents(t, baseUrl);

    const start = await client.post('/api/live-attempts', {
      body: {
        action: 'start',
        event_type: '오토크로스',
        attempt_id: 'serial-attempt-expired',
        event_name: '다이나믹',
        team: { num: 5, univ: 'SSE대학교', team: 'SSE팀' },
      },
      cookie: adminCookie,
    });
    assert.equal(start.status, 201);
    const started = await start.json();

    const pendingExpiry = sse.nextEvent(
      'live-attempt',
      (data) => !data.active && data.attempt_id === 'serial-attempt-expired',
    );
    fixture.service.runLiveAttemptWatch(Date.parse(started.started_at) + 10 * 60 * 1000 + 1);
    const expired = await pendingExpiry;
    assert.equal(expired.data.reason, 'timeout');
  });

  it('POST /api/records broadcasts full row with record field', async (t) => {
    const sse = await openTrafficEvents(t, baseUrl);

    const changed = sse.nextEvent('records', (data) => data.type === 'add');
    const res = await client.post('/api/records', {
      body: {
        name: 'SSE 테스트 1차',
        data: {
          time: '2026-01-01T11:00:00',
          type: '가속',
          entry: { num: 5, univ: 'SSE대학교', team: 'SSE팀' },
          result: 12345,
        },
      },
      cookie: adminCookie,
    });
    assert.equal(res.status, 201);

    const addEvent = await changed;
    assert.ok(addEvent.data.record, 'event should have record field');
    assert.equal(addEvent.data.record.num, 5);
    assert.equal(addEvent.data.record.univ, 'SSE대학교');
    assert.equal(addEvent.data.record.team, 'SSE팀');
    assert.equal(addEvent.data.record.type, '가속');
    assert.equal(addEvent.data.record.result, 12345);
    assert.ok(addEvent.data.record.rowid, 'record should have rowid');
    assert.ok(Array.isArray(addEvent.data.recordFiles), 'should include recordFiles');
  });

  it('PATCH /api/records/:name/:rowid broadcasts full updated row', async (t) => {
    const tableName = await createRecord(client, 'SSE 갱신', 5);
    const listRes = await client.get(`/api/records/${encodeURIComponent(tableName)}`, { cookie: adminCookie });
    const [row] = await listRes.json();
    const rowid = row.rowid;

    const sse = await openTrafficEvents(t, baseUrl);

    const changed = sse.nextEvent('records', (data) => data.type === 'update');
    const res = await client.patch(`/api/records/${encodeURIComponent(tableName)}/${rowid}`, {
      body: { field: 'cones', value: 2 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);

    const updateEvent = await changed;
    assert.ok(updateEvent.data.record, 'event should have record field');
    assert.equal(updateEvent.data.record.rowid, rowid);
    assert.equal(updateEvent.data.record.num, 5);
    assert.equal(updateEvent.data.record.cones, 2);
    assert.equal(updateEvent.data.field, 'cones');
    assert.ok(Array.isArray(updateEvent.data.recordFiles), 'should include recordFiles');

    // Cleanup: delete the test table
    await client.delete(`/api/records/${encodeURIComponent(tableName)}`, { cookie: adminCookie });
  });
});

describe('Wireless state & SSE', () => {
  it('GET /api/wireless/state returns light/mapping/telemetry/bridge', async () => {
    const res = await client.get('/api/wireless/state', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const s = await res.json();
    assert.ok(s.light && 'debounce_ms' in s.light);
    assert.ok(Array.isArray(s.mapping));
    assert.ok(Array.isArray(s.telemetry));
    assert.ok(s.bridge && 'online' in s.bridge);
  });

  it('SSE init frame includes the wireless block', async (t) => {
    const sse = await openTrafficEvents(t, baseUrl);
    const { init } = sse;
    assert.ok(init, 'init event received');
    assert.ok(init.data.wireless, 'init has wireless block');
    assert.ok('light' in init.data.wireless);
    assert.ok(Array.isArray(init.data.wireless.mapping));
    assert.ok(Array.isArray(init.data.wireless.telemetry));
    assert.ok('bridge' in init.data.wireless);
  });

  it('ingest broadcasts wireless:event over SSE', async (t) => {
    const sse = await openTrafficEvents(t, baseUrl);
    const changed = sse.nextEvent('wireless:event');
    await client.post('/api/wireless/ingest', {
      body: { events: [{ node_id: '5', master_tick: '5000', ev_seq: 1, rssi: -60, snr: 11 }] },
      cookie: adminCookie,
    });
    const ev = await changed;
    assert.ok(ev, 'received wireless:event');
    assert.ok(ev.data.events.some(x => x.node_id === '5'));
  });

  it('mapping PUT broadcasts wireless:mapping over SSE', async (t) => {
    const sse = await openTrafficEvents(t, baseUrl);
    const changed = sse.nextEvent('wireless:mapping');
    await client.put('/api/wireless/mapping/6', { body: { event_type: '오토크로스', role: 'finish' }, cookie: adminCookie });
    const ev = await changed;
    assert.ok(ev, 'received wireless:mapping');
    assert.equal(ev.data.node_id, '6');
    await client.delete('/api/wireless/mapping/6', { cookie: adminCookie });
  });
});
