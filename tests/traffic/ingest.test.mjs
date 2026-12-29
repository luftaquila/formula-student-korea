import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp } from '../helpers/test-utils.mjs';
import { startTraffic, adminCookie } from './fixture.mjs';

const fixture = useTestApp(startTraffic, { perTest: true });
let client, db;
beforeEach(() => { ({ client, db } = fixture); });

describe('Wireless security observation (sec_drop baseline)', () => {
  const node = 'sectest-node';
  const secLogs = () =>
    db.prepare("SELECT detail FROM logs WHERE action = 'wireless.security' AND target = ?").all(`node ${node}`);

  async function ingestSecDrop(sec_drop) {
    const res = await client.post('/api/wireless/ingest', {
      body: { telemetry: [{ node_id: node, sec_drop }] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
  }

  it('does not warn on first observation of a non-zero counter (no baseline yet)', async () => {
    // 첫 관측 = TTL prune 후 재등장과 동일(prev 비어 있음). 없는 0 기준과 비교해
    // 거짓 증가 경고를 내면 안 된다.
    await ingestSecDrop(5);
    assert.equal(secLogs().length, 0, 'first sight of sec_drop=5 must not emit a security warning');
  });

  it('does not warn when the counter is unchanged after re-appearing', async () => {
    await ingestSecDrop(5);
    await ingestSecDrop(5);
    assert.equal(secLogs().length, 0, 'unchanged counter must not warn');
  });

  it('warns only on a genuine increase over the established baseline', async () => {
    await ingestSecDrop(5);
    await ingestSecDrop(8);
    const logs = secLogs();
    assert.equal(logs.length, 1, 'a real increase must emit exactly one warning');
    assert.equal(JSON.parse(logs[0].detail).delta, 3, 'delta must be measured from the real baseline (8-5)');
  });
});

describe('POST /api/wireless/ingest', () => {
  it('stores events and preserves 64-bit master_tick as string', async () => {
    const bigTick = '1844674407370955161'; // > 2^53, must survive as string
    const res = await client.post('/api/wireless/ingest', {
      body: { checkpoints: false, events: [{ node_id: '1', master_tick: bigTick, ev_seq: 1, rssi: -70.5, snr: 9.25 }] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.stored, 1);
    assert.equal(data.deduped, 0);

    const listRes = await client.get('/api/wireless/events?since=0', { cookie: adminCookie });
    const rows = await listRes.json();
    const row = rows.find(r => r.node_id === '1' && r.ev_seq === 1);
    assert.ok(row, 'event row should be present');
    assert.equal(row.master_tick, bigTick, 'master_tick string preserved');
    assert.equal(row.rssi, -70.5);
    assert.equal(Object.hasOwn(row, 'raw'), false);
    const audit = db.prepare(`
      SELECT actor_email, detail FROM logs
      WHERE action = 'wireless.ingest' AND level = 'info'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.equal(audit.actor_email, 'admin@test.com');
    const detail = JSON.parse(audit.detail);
    assert.deepEqual(detail.counts, { events: 1, telemetry: 0, stored: 1, deduped: 0, rejected: 0 });
    assert.deepEqual(detail.source_nodes, ['1']);
    assert.ok(detail.event_id_range.first <= detail.event_id_range.last);
  });

  it('is idempotent on (node_id, ev_seq, master_tick) — retransmits dedupe', async () => {
    // 재전송은 같은 node_id·ev_seq·ev_master_t로 다시 도착하므로 한 번만 저장된다.
    const ev = { node_id: '2', master_tick: '1000', ev_seq: 7 };
    const r1 = await client.post('/api/wireless/ingest', { body: { events: [ev] }, cookie: adminCookie });
    assert.equal((await r1.json()).stored, 1);
    const r2 = await client.post('/api/wireless/ingest', { body: { events: [ev] }, cookie: adminCookie });
    const d2 = await r2.json();
    assert.equal(d2.stored, 0);
    assert.equal(d2.deduped, 1);
  });

  it('a reused ev_seq with a new master_tick is NOT deduped (node reboot / seq wrap)', async () => {
    // 노드 재부팅/16-bit seq wrap으로 ev_seq가 재사용돼도 master_tick이 다르면 별개 이벤트.
    // (node_id, ev_seq)만으로 dedupe하면 진짜 이벤트가 옛 행과 충돌해 조용히 사라진다.
    const a = { node_id: 'reboot', master_tick: '5000', ev_seq: 3 };
    const b = { node_id: 'reboot', master_tick: '9000', ev_seq: 3 }; // 같은 seq, 새 tick
    assert.equal((await (await client.post('/api/wireless/ingest', { body: { events: [a] }, cookie: adminCookie })).json()).stored, 1);
    const d = await (await client.post('/api/wireless/ingest', { body: { events: [b] }, cookie: adminCookie })).json();
    assert.equal(d.stored, 1, 'new master_tick → stored, not deduped');
    assert.equal(d.deduped, 0);
  });

  it('skips a malformed item but stores the good ones in the same batch (no batch-wide loss)', async () => {
    // 시리얼 라인 깨짐 등으로 한 항목이 불량이어도 같은 flush의 정상 이벤트는 저장돼야 한다.
    const res = await client.post('/api/wireless/ingest', {
      body: { events: [
        { node_id: 'mix', master_tick: '111', ev_seq: 1 },           // good
        { node_id: 'mix', master_tick: 'not-a-number', ev_seq: 2 },  // bad master_tick → skip
        { node_id: 'mix', master_tick: '222', ev_seq: 3 },           // good
      ] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200, 'request succeeds (per-item skip, not batch reject)');
    const d = await res.json();
    assert.equal(d.stored, 2, 'both good events stored');
    assert.equal(d.rejected, 1, 'one bad item rejected');

    const rows = await (await client.get('/api/wireless/events?since=0', { cookie: adminCookie })).json();
    assert.ok(rows.some(r => r.node_id === 'mix' && r.ev_seq === 1));
    assert.ok(rows.some(r => r.node_id === 'mix' && r.ev_seq === 3));
    assert.ok(!rows.some(r => r.node_id === 'mix' && r.ev_seq === 2), 'bad item not stored');
  });

  it('rejects an oversized batch (>200) as a malformed request', async () => {
    const events = Array.from({ length: 201 }, (_, i) => ({ node_id: 'big', master_tick: String(i + 1), ev_seq: i }));
    const res = await client.post('/api/wireless/ingest', { body: { events }, cookie: adminCookie });
    assert.equal(res.status, 400);
  });

  it('exposes a monotonic lastEventId for client reconnect backfill', async () => {
    const before = (await (await client.get('/api/wireless/state', { cookie: adminCookie })).json()).lastEventId;
    assert.equal(typeof before, 'number');
    await client.post('/api/wireless/ingest', { body: { events: [{ node_id: 'lid', master_tick: '1', ev_seq: 1 }] }, cookie: adminCookie });
    const after = (await (await client.get('/api/wireless/state', { cookie: adminCookie })).json()).lastEventId;
    assert.ok(after > before, 'lastEventId advances after a new event');
  });

  it('backfill endpoint returns events with id > since in ascending order', async () => {
    // 재연결 클라이언트가 누락분을 받는 경로. since 이후만, id 오름차순.
    const since = (await (await client.get('/api/wireless/state', { cookie: adminCookie })).json()).lastEventId;
    await client.post('/api/wireless/ingest', { body: { events: [
      { node_id: 'bf', master_tick: '10', ev_seq: 1 },
      { node_id: 'bf', master_tick: '20', ev_seq: 2 },
    ] }, cookie: adminCookie });
    const rows = await (await client.get(`/api/wireless/events?since=${since}`, { cookie: adminCookie })).json();
    assert.ok(rows.length >= 2, 'missed events returned');
    assert.ok(rows.every(r => r.id > since), 'only events after since');
    for (let i = 1; i < rows.length; i++) assert.ok(rows[i].id > rows[i - 1].id, 'ascending id');
  });

  it('keeps latest telemetry in live state without persisted snapshots', async () => {
    await client.post('/api/wireless/ingest', {
      body: { telemetry: [{ node_id: 'tnode', rssi: -80, snr: 5, offset_us: 100, skew_ppm: 3.0, latency_ms: 20, link_state: 'online' }] },
      cookie: adminCookie,
    });
    await client.post('/api/wireless/ingest', {
      body: { telemetry: [{ node_id: 'tnode', rssi: -82, snr: 6, offset_us: 120, skew_ppm: 3.1, latency_ms: 22, link_state: 'online' }] },
      cookie: adminCookie,
    });
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wireless_telemetry'").get();
    assert.equal(table, undefined, 'wireless_telemetry table is removed');

    const stateRes = await client.get('/api/wireless/state', { cookie: adminCookie });
    const state = await stateRes.json();
    const live = state.telemetry.find(t => t.node_id === 'tnode');
    assert.ok(live, 'live telemetry present');
    assert.equal(live.rssi, -82, 'live state reflects latest values');
    assert.equal(live.offset_us, 120);
  });

  it('last_seen reflects firmware last_seen_ms (age), not ingest time', async () => {
    // A diag line reporting "lost" carries a large age; "수신"은 ingest 시각이 아니라
    // 마스터가 마지막으로 들은 시각이어야 한다(= now - last_seen_ms).
    const before = Date.now();
    await client.post('/api/wireless/ingest', {
      body: { telemetry: [{ node_id: 'agednode', rssi: -90, snr: 2, skew_ppm: 0, link_state: 'lost', last_seen_ms: 20000 }] },
      cookie: adminCookie,
    });
    const after = Date.now();

    const state = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
    const live = state.telemetry.find(t => t.node_id === 'agednode');
    assert.ok(live, 'live telemetry present');
    const age = after - new Date(live.last_seen).getTime();
    // 20s age (±오차) — 절대 "방금"이면 안 됨.
    assert.ok(age >= 20000 - 100 && age <= 20000 + (after - before) + 100,
      `last_seen should be ~20s old, got ${age}ms`);
  });

  it('last_seen falls back to ingest time when last_seen_ms is absent', async () => {
    const before = Date.now();
    await client.post('/api/wireless/ingest', {
      body: { telemetry: [{ node_id: 'freshnode', rssi: -70, snr: 8, skew_ppm: 1, link_state: 'online' }] },
      cookie: adminCookie,
    });
    const after = Date.now();
    const state = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
    const live = state.telemetry.find(t => t.node_id === 'freshnode');
    assert.ok(live, 'live telemetry present');
    const seen = new Date(live.last_seen).getTime();
    assert.ok(seen >= before - 100 && seen <= after + 100, 'last_seen ~= ingest time on fallback');
  });

  it('carries temperature and battery through to live state', async () => {
    await client.post('/api/wireless/ingest', {
      body: { telemetry: [{ node_id: 'battnode', rssi: -75, snr: 7, skew_ppm: 2, link_state: 'online', temp_c10: 235, batt_mv: 3920 }] },
      cookie: adminCookie,
    });
    const state = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
    const live = state.telemetry.find(t => t.node_id === 'battnode');
    assert.ok(live, 'live telemetry present');
    assert.equal(live.temp_c10, 235, 'die temp (deci-C) carried through');
    assert.equal(live.batt_mv, 3920, 'battery mV carried through');
  });

  it('accepts the master self-diag row (node 0) with temp + charge-rail mV', async () => {
    await client.post('/api/wireless/ingest', {
      body: { telemetry: [{ node_id: '0', link_state: 'online', temp_c10: 310, batt_mv: 4280 }] },
      cookie: adminCookie,
    });
    const state = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
    const master = state.telemetry.find(t => t.node_id === '0');
    assert.ok(master, 'master row present');
    assert.equal(master.temp_c10, 310);
    assert.equal(master.batt_mv, 4280);
  });

  it('leaves temp/batt null when absent', async () => {
    await client.post('/api/wireless/ingest', {
      body: { telemetry: [{ node_id: 'notempnode', rssi: -70, link_state: 'online' }] },
      cookie: adminCookie,
    });
    const state = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
    const live = state.telemetry.find(t => t.node_id === 'notempnode');
    assert.ok(live, 'live telemetry present');
    assert.equal(live.temp_c10, null);
    assert.equal(live.batt_mv, null);
  });

  it('POST /bridge/offline clears bridge.online immediately', async () => {
    await client.post('/api/wireless/ingest', {
      body: { telemetry: [{ node_id: '1', link_state: 'online' }] },
      cookie: adminCookie,
    });
    let s = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
    assert.equal(s.bridge.online, true, 'bridge online after ingest');

    const res = await client.post('/api/wireless/bridge/offline', { cookie: adminCookie });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).online, false);

    s = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
    assert.equal(s.bridge.online, false, 'bridge offline without waiting for the 15s watchdog');
  });

  it('keeps bridge memory and persistence aligned across failed online and offline transitions', async () => {
    await client.post('/api/wireless/bridge/offline', { cookie: adminCookie });
    db.exec(`CREATE TRIGGER reject_bridge_online
      BEFORE UPDATE OF bridge_online ON wireless_light
      WHEN NEW.bridge_online = 1
      BEGIN SELECT RAISE(ABORT, 'injected bridge online failure'); END`);
    try {
      const failedOnline = await client.post('/api/wireless/ingest', {
        body: { events: [{ node_id: 'bridge-recovery', master_tick: '1', ev_seq: 1 }] },
        cookie: adminCookie,
      });
      assert.equal(failedOnline.status, 500);
      let state = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
      assert.equal(state.bridge.online, false);
      assert.equal(state.light.bridge_online, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM wireless_event WHERE node_id = 'bridge-recovery'").get().count, 0);
    } finally {
      db.exec('DROP TRIGGER reject_bridge_online');
    }

    const recovered = await client.post('/api/wireless/ingest', {
      body: { events: [{ node_id: 'bridge-recovery', master_tick: '1', ev_seq: 1 }] },
      cookie: adminCookie,
    });
    assert.equal(recovered.status, 200);
    let state = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
    assert.equal(state.bridge.online, true);
    assert.equal(state.light.bridge_online, 1);

    db.exec(`CREATE TRIGGER reject_bridge_offline
      BEFORE UPDATE OF bridge_online ON wireless_light
      WHEN NEW.bridge_online = 0
      BEGIN SELECT RAISE(ABORT, 'injected bridge offline failure'); END`);
    try {
      const failedOffline = await client.post('/api/wireless/bridge/offline', { cookie: adminCookie });
      assert.equal(failedOffline.status, 500);
      assert.equal(await failedOffline.text(), '브리지 상태를 저장할 수 없습니다.');
      state = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
      assert.equal(state.bridge.online, true);
      assert.equal(state.light.bridge_online, 1);
    } finally {
      db.exec('DROP TRIGGER reject_bridge_offline');
    }

    const offline = await client.post('/api/wireless/bridge/offline', { cookie: adminCookie });
    assert.equal(offline.status, 200);
    state = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
    assert.equal(state.bridge.online, false);
    assert.equal(state.light.bridge_online, 0);

    const warnings = db.prepare(`
      SELECT action, detail FROM logs
      WHERE level = 'warn' AND action IN ('wireless.ingest', 'wireless.bridge')
        AND detail LIKE '%injected bridge%'
      ORDER BY id
    `).all();
    assert.deepEqual(warnings.map((row) => row.action), ['wireless.ingest', 'wireless.bridge']);
    assert.match(JSON.parse(warnings[0].detail).error, /injected bridge online failure/);
    assert.equal(JSON.parse(warnings[0].detail).phase, 'database_mutation');
    assert.match(JSON.parse(warnings[1].detail).error, /injected bridge offline failure/);
    assert.equal(JSON.parse(warnings[1].detail).phase, 'bridge_transition');
  });
});

describe("Wireless debounce setting", () => {
  it("defaults to 300ms in state", async () => {
    const s = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
    assert.equal(s.light.debounce_ms, 300);
  });

  it("PUT updates the window and reflects in state (shared via light row)", async () => {
    const res = await client.put('/api/wireless/debounce', { body: { ms: 250 }, cookie: adminCookie });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).debounce_ms, 250);
    const s = await (await client.get('/api/wireless/state', { cookie: adminCookie })).json();
    assert.equal(s.light.debounce_ms, 250);
    // restore default
    await client.put('/api/wireless/debounce', { body: { ms: 300 }, cookie: adminCookie });
  });

  it("accepts 0 (debounce off)", async () => {
    const res = await client.put('/api/wireless/debounce', { body: { ms: 0 }, cookie: adminCookie });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).debounce_ms, 0);
    await client.put('/api/wireless/debounce', { body: { ms: 300 }, cookie: adminCookie });
  });

  it("rejects out-of-range or non-integer values", async () => {
    assert.equal((await client.put('/api/wireless/debounce', { body: { ms: -1 }, cookie: adminCookie })).status, 400);
    assert.equal((await client.put('/api/wireless/debounce', { body: { ms: 99999 }, cookie: adminCookie })).status, 400);
    assert.equal((await client.put('/api/wireless/debounce', { body: { ms: 1.5 }, cookie: adminCookie })).status, 400);
    assert.equal((await client.put('/api/wireless/debounce', { body: {}, cookie: adminCookie })).status, 400);
  });
});

describe('Wireless mapping', () => {
  it('GET returns array (initially without our node)', async () => {
    const res = await client.get('/api/wireless/mapping', { cookie: adminCookie });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(await res.json()));
  });

  async function mapStart() {
    const res = await client.put('/api/wireless/mapping/3', {
      body: { event_type: '가속', role: 'start', label: '출발선' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    return res.json();
  }

  it('PUT upserts a mapping', async () => {
    const row = await mapStart();
    assert.equal(row.node_id, '3');
    assert.equal(row.event_type, '가속');
    assert.equal(row.role, 'start');

    const list = await (await client.get('/api/wireless/mapping', { cookie: adminCookie })).json();
    assert.ok(list.some(m => m.node_id === '3' && m.role === 'start'));
  });

  it('PUT rejects invalid event_type and invalid role', async () => {
    const r1 = await client.put('/api/wireless/mapping/3', { body: { event_type: '없는종목', role: 'start' }, cookie: adminCookie });
    assert.equal(r1.status, 400);
    const r2 = await client.put('/api/wireless/mapping/3', { body: { event_type: '가속', role: 'middle' }, cookie: adminCookie });
    assert.equal(r2.status, 400);
  });

  it('PUT updates existing node_id (no duplicate row)', async () => {
    await mapStart();
    await client.put('/api/wireless/mapping/3', { body: { event_type: '오토크로스', role: 'start' }, cookie: adminCookie });
    const list = await (await client.get('/api/wireless/mapping', { cookie: adminCookie })).json();
    const rows3 = list.filter(m => m.node_id === '3');
    assert.equal(rows3.length, 1);
    assert.equal(rows3[0].event_type, '오토크로스');
  });

  it('DELETE removes the mapping', async () => {
    await mapStart();
    const res = await client.delete('/api/wireless/mapping/3', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const list = await (await client.get('/api/wireless/mapping', { cookie: adminCookie })).json();
    assert.ok(!list.some(m => m.node_id === '3'));
  });
});

describe('Wireless auth enforcement', () => {
  it('POST /api/wireless/ingest without auth returns 401', async () => {
    const res = await client.post('/api/wireless/ingest', { body: { events: [] } });
    assert.equal(res.status, 401);
  });
  it('PUT /api/wireless/mapping/:node without auth returns 401', async () => {
    const res = await client.put('/api/wireless/mapping/9', { body: { event_type: '가속', role: 'start' } });
    assert.equal(res.status, 401);
  });
  it('PUT /api/wireless/physical-event without auth returns 401', async () => {
    const res = await client.put('/api/wireless/physical-event', { body: { event_type: '가속' } });
    assert.equal(res.status, 401);
  });
  it('GET /api/wireless/state without auth returns 401', async () => {
    const res = await client.get('/api/wireless/state');
    assert.equal(res.status, 401);
  });
});
