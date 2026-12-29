import assert from 'node:assert/strict';
import {
  startTestApp,
  makeAuthCookie,
  setupTestEnv,
  TRUST_JWT,
} from '../helpers/test-utils.mjs';
import { createQueueApp } from '../../competition/modules/queue/index.mjs';

setupTestEnv();

export const TEST_TEAMS = {
  1: { id: 1, num: 1, univ: '서울대', team: '팀A', active: true },
  2: { id: 2, num: 2, univ: '카이스트', team: '팀B', active: true },
  3: { id: 3, num: 3, univ: '연세대', team: '팀C', active: true },
};
export const teamStore = {
  moduleEntries: () => TEST_TEAMS,
  getByNumber: (_year, num, { includeInactive = false } = {}) => {
    if (Number(num) === 999) return null;
    const team = TEST_TEAMS[num]
      ?? { id: Number(num), num: Number(num), univ: '테스트대', team: `팀${num}`, active: true };
    return team.active || includeInactive ? team : null;
  },
};

export const studentCookie = makeAuthCookie({ email: 'student@test.com', name: 'Student', role: 'student' });
export const officialCookie = makeAuthCookie({ email: 'official@test.com', name: 'Official', role: 'official' });
export const chiefCookie = makeAuthCookie({ email: 'chief@test.com', name: 'Chief', role: 'chief' });
export const adminCookie = makeAuthCookie({ email: 'admin@test.com', name: 'Admin', role: 'admin' });
export const queueOperatorCookie = makeAuthCookie({
  email: 'queue-operator@test.com', name: 'Queue Operator', role: 'official', permissions: ['queue.operate'],
});
export const queueManagerCookie = makeAuthCookie({
  email: 'queue-manager@test.com', name: 'Queue Manager', role: 'official', permissions: ['queue.manage'],
});
export const inspectionManagerCookie = makeAuthCookie({
  email: 'inspection-manager@test.com', name: 'Inspection Manager', role: 'official', permissions: ['inspection.manage'],
});

const validateDevice = async (token) => {
  if (token === 'queue-device-token') {
    return { valid: true, id: 'queue-tablet', name: 'Queue Tablet', scope: 'kiosk.queue.register' };
  }
  if (token === 'registration-device-token') {
    return { valid: true, id: 'registration-tablet', name: 'Registration Tablet', scope: 'kiosk.registration.register' };
  }
  return { valid: false };
};

export function withFailureTimeout(promise, label, timeoutMs = 2_000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export const SMS_CONFIG = {
  naver_cloud_access_key: 'access',
  naver_cloud_secret_key: 'secret',
  naver_cloud_sms_service_id: 'service',
  phone_number_sms_sender: '01000000000',
};

export function stopQueue(service) {
  service.closeSms();
  service.closeRateLimits();
}

export function startQueue(options = {}) {
  return startTestApp(createQueueApp,
    { validateUser: TRUST_JWT, validateDevice, teamStore, ...options },
    { stop: stopQueue },
  );
}

export async function registerTeam(client, num, ...types) {
  for (const type of types) {
    const response = await client.post('/api/admin/register/' + type, {
      body: { num, phone: '01012345678' }, cookie: chiefCookie,
    });
    assert.equal(response.status, 201, type);
  }
}

export function boothOccupancy(db, type, booth = 1) {
  return db.prepare("SELECT occupied_by, entered_at FROM booth WHERE inspection = ? AND booth_num = ?").get(type, booth);
}
