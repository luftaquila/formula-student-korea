import assert from 'node:assert/strict';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import {
  startTestApp,
  makeAuthCookie,
  setupTestEnv,
  TRUST_JWT,
} from '../helpers/test-utils.mjs';
import { healthyWirelessBatch, readWirelessClock, wirelessProtocolClient } from '../helpers/wireless-fixtures.mjs';
import { openSse } from '../helpers/sse.mjs';
import { createTrafficApp } from '../../competition/modules/traffic/index.mjs';

setupTestEnv();

export const adminCookie = makeAuthCookie({ email: 'admin@test.com', name: 'Admin', role: 'admin' });
export const trafficOperatorCookie = makeAuthCookie({
  email: 'traffic-operator@test.com', name: 'Traffic Operator', role: 'official', permissions: ['traffic.operate'],
});
export const trafficManagerCookie = makeAuthCookie({
  email: 'traffic-manager@test.com', name: 'Traffic Manager', role: 'official', permissions: ['traffic.manage'],
});
export const unrelatedOfficialCookie = makeAuthCookie({
  email: 'inspection-manager@test.com', name: 'Inspection Manager', role: 'official', permissions: ['inspection.manage'],
});

export async function startTraffic(options = {}) {
  const app = await startTestApp(createTrafficApp, { readWirelessClock, validateUser: TRUST_JWT, ...options });
  const client = wirelessProtocolClient(app.client);
  return {
    ...app,
    client,
    refreshWirelessQuality: eventType => refreshWirelessQuality(app.db, client, eventType),
  };
}

export async function openTrafficEvents(t, baseUrl) {
  const stream = await openSse(baseUrl + '/api/events', adminCookie);
  t.after(stream.close);
  const init = await stream.nextEvent('init');
  return { ...stream, init };
}

export async function createRecord(client, name, num = 1) {
  const response = await client.post('/api/records', {
    body: {
      name,
      data: {
        time: '2026-01-01T10:00:00', type: '가속',
        entry: { num, univ: '서울대', team: '팀A' }, result: 50000,
      },
    },
    cookie: adminCookie,
  });
  assert.equal(response.status, 201);
  return 'FSK ' + currentCompetitionYear() + ' ' + name;
}

const QUALITY_ROLES = {
  '가속': ['start', 'finish'],
  '스키드패드': ['start'],
  '오토크로스': ['start', 'finish'],
  '내구': ['start'],
};
const QUALITY_SLUG = { '가속': 'accel', '스키드패드': 'skid', '오토크로스': 'auto', '내구': 'endurance' };

async function refreshWirelessQuality(db, client, eventType) {
  const required = QUALITY_ROLES[eventType] || [];
  let mappings = db.prepare('SELECT node_id, role FROM wireless_mapping WHERE event_type = ? AND enabled != 0').all(eventType);
  for (const role of required) {
    if (mappings.some((mapping) => mapping.role === role)) continue;
    const node = `health-${QUALITY_SLUG[eventType]}-${role}`;
    const mapped = await client.put(`/api/wireless/mapping/${node}`, {
      body: { event_type: eventType, role }, cookie: adminCookie,
    });
    assert.equal(mapped.status, 200);
  }
  mappings = db.prepare('SELECT node_id FROM wireless_mapping WHERE event_type = ? AND enabled != 0').all(eventType);
  const ingest = await client.post('/api/wireless/ingest', {
    body: healthyWirelessBatch(mappings.map(({ node_id }) => node_id)),
    cookie: adminCookie,
  });
  assert.equal(ingest.status, 200);
}
