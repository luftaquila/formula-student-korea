import {
  PERMISSION_KEYS, accessCatalog, disabledGrants, expandPermissions, normalizeAccessGrants,
} from "../../../shared/common/access-control.js";
import { validSelection } from "../input.mjs";

export function accessSnapshot(user, storedGrants = []) {
  const grants = user.role === "official" ? storedGrants : [];
  return {
    grants,
    permissions: user.role === "admin" ? [...PERMISSION_KEYS] : expandPermissions(grants),
    accessRevision: Number(user.access_revision) || 0,
  };
}

// A list or bulk edit has one consistent read of the selected officials' grants.
// Authentication continues to look up just the current account on every request.
function storedByUser(db, users) {
  const ids = users.filter(user => user.role === "official").map(user => user.id);
  const byUser = new Map(ids.map(id => [id, []]));
  if (ids.length) {
    const rows = db.prepare(`
      SELECT user_id, permission_key FROM user_permission
      WHERE user_id IN (SELECT value FROM json_each(?)) ORDER BY user_id, permission_key
    `).all(JSON.stringify(ids));
    for (const row of rows) byUser.get(row.user_id).push(row.permission_key);
  }
  return byUser;
}

export function createUserAccessService({ db, features }) {
  const catalog = accessCatalog(features);
  const assignableKeys = new Set(catalog.permissions.map(({ key }) => key));
  const isAssignable = key => assignableKeys.has(key);

  const list = db.transaction(() => {
    const users = db.prepare(`
      SELECT id, email, name, role, realname, phone, affiliation, active, created_at, access_revision
      FROM users ORDER BY id
    `).all();
    const stored = storedByUser(db, users);
    return users.map(user => ({ ...user, ...accessSnapshot(user, stored.get(user.id)) }));
  });

  function validate(targets, grants) {
    if (!Array.isArray(targets) || !validSelection(targets.map(target => target?.id)) ||
        !targets.every(({ expectedRevision }) => Number.isSafeInteger(expectedRevision) && expectedRevision >= 0) ||
        !Array.isArray(grants)) return "INVALID_ACCESS_REQUEST";
    if (new Set(grants).size !== grants.length || grants.some(key => !isAssignable(key))) {
      return "INVALID_ACCESS_KEY";
    }
    return null;
  }

  const replace = db.transaction((targets, grants) => {
    const expected = new Map(targets.map(target => [target.id, target.expectedRevision]));
    const ids = [...expected.keys()];
    const selected = JSON.stringify(ids);
    const query = db.prepare(`
      SELECT id, email, role, access_revision FROM users
      WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id
    `);
    const users = query.all(selected);
    const found = new Set(users.map(user => user.id));
    if (found.size !== ids.length) return { missing: ids.filter(id => !found.has(id)) };
    const nonOfficial = users.filter(user => user.role !== "official");
    if (nonOfficial.length) return { nonOfficial };

    const stored = storedByUser(db, users);
    const before = new Map(users.map(user => [user.id, accessSnapshot(user, stored.get(user.id))]));
    const stale = users.flatMap(({ id, email, access_revision }) =>
      access_revision === expected.get(id) ? [] : [{ id, email, current: before.get(id) }]);
    if (stale.length) return { stale };

    const normalized = normalizeAccessGrants(grants);
    const clear = db.prepare("DELETE FROM user_permission WHERE user_id = ?");
    const insert = db.prepare("INSERT INTO user_permission (user_id, permission_key) VALUES (?, ?)");
    const bump = db.prepare("UPDATE users SET access_revision = access_revision + 1 WHERE id = ?");
    for (const { id } of users) {
      const kept = disabledGrants(stored.get(id), features);
      clear.run(id);
      for (const key of [...normalized, ...kept]) insert.run(id, key);
      bump.run(id);
    }

    const updated = query.all(selected);
    const saved = storedByUser(db, updated);
    return {
      grants: normalized,
      changes: updated.map(user => ({
        id: user.id, email: user.email, before: before.get(user.id), after: accessSnapshot(user, saved.get(user.id)),
      })),
    };
  });

  return { catalog, isAssignable, list, validate, replace };
}
