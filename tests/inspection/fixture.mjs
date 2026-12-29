import assert from 'node:assert/strict';
import {
  startTestApp,
  makeAuthCookie,
  setupTestEnv,
  TRUST_JWT,
} from '../helpers/test-utils.mjs';
import { createInspectionApp } from '../../competition/modules/inspection/index.mjs';

setupTestEnv();

export const adminCookie = makeAuthCookie({ email: 'admin@test.com', name: 'Admin', role: 'admin' });
export const managedNameAdminCookie = makeAuthCookie({
  email: 'managed-admin@test.com', name: 'Google Admin', realname: 'Managed Admin', role: 'admin',
});
export const unnamedAdminCookie = makeAuthCookie({ email: 'unnamed-admin@test.com', role: 'admin' });
export const chiefCookie = makeAuthCookie({ email: 'chief@test.com', name: 'Chief', role: 'chief' });
export const officialCookie = makeAuthCookie({
  email: 'official@test.com', name: 'Official Account', realname: 'Official', role: 'official',
});
export const secondOfficialCookie = makeAuthCookie({
  email: 'second@test.com', name: 'Second Official Account', realname: 'Second Official', role: 'official',
});
export const unnamedOfficialCookie = makeAuthCookie({ email: 'unnamed@test.com', role: 'official' });
export const inspectionOperatorCookie = makeAuthCookie({
  email: 'inspection-operator@test.com', name: 'Inspection Operator', role: 'official',
  permissions: ['inspection.operate'],
});
export const inspectionManagerCookie = makeAuthCookie({
  email: 'inspection-manager@test.com', name: 'Inspection Manager', role: 'official',
  permissions: ['inspection.manage'],
});
export const queueManagerCookie = makeAuthCookie({
  email: 'queue-manager@test.com', name: 'Queue Manager', role: 'official', permissions: ['queue.manage'],
});

export function startInspection(options = {}) {
  return startTestApp(createInspectionApp, { validateUser: TRUST_JWT, ...options });
}

export async function createTemplateNode(client, body, cookie = adminCookie) {
  const response = await client.post('/api/sheet/template', { body, cookie });
  assert.equal(response.status, 200, body.name);
  const data = await response.json();
  assert.ok(data.id);
  return Number(data.id);
}

export async function createTemplateGroup(client, year, category, subcategory, group) {
  const categoryId = await createTemplateNode(client, { year, level: 'category', name: category });
  const subcategoryId = await createTemplateNode(client, {
    year, level: 'subcategory', name: subcategory, parent_id: categoryId,
  });
  const groupId = await createTemplateNode(client, {
    year, level: 'group', name: group, parent_id: subcategoryId,
  });
  const addItem = (name, answer_type) => createTemplateNode(client, {
    year, level: 'item', parent_id: groupId, name, answer_type,
  });
  return { categoryId, subcategoryId, groupId, addItem };
}
