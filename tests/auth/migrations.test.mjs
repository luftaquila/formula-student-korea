import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { tmpDbPath, cleanup } from '../helpers/test-utils.mjs';
import { createAuthApp } from '../../auth/index.mjs';
import './fixture.mjs';

const require = createRequire(import.meta.resolve('../../auth/index.mjs'));
const Database = require('better-sqlite3');

describe('Role schema migration', () => {
  it('maps retired roles to grant-free officials and flattens preview bundles', () => {
    const legacyPath = tmpDbPath();
    let legacyDb;
    let migratedDb;

    try {
      legacyDb = new Database(legacyPath);
      legacyDb.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          email TEXT UNIQUE NOT NULL,
          name TEXT,
          role TEXT NOT NULL CHECK(role IN ('admin', 'master', 'chief', 'official', 'staff', 'student')),
          memo TEXT DEFAULT '',
          realname TEXT DEFAULT '',
          phone TEXT DEFAULT '',
          affiliation TEXT DEFAULT '',
          created_at TEXT,
          active INTEGER DEFAULT 1
        );
        INSERT INTO users (email, name, role, affiliation) VALUES
          ('preserved@test.com', 'Preserved', 'official', '기존 소속'),
          ('legacy-staff@test.com', 'Legacy Staff', 'staff', ''),
          ('legacy-chief@test.com', 'Legacy Chief', 'chief', ''),
          ('legacy-master@test.com', 'Legacy Master', 'master', '');
        CREATE TABLE user_permission_bundle (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          bundle_key TEXT NOT NULL,
          PRIMARY KEY (user_id, bundle_key)
        );
        CREATE TABLE user_permission (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          permission_key TEXT NOT NULL,
          PRIMARY KEY (user_id, permission_key)
        );
        INSERT INTO user_permission_bundle
          SELECT id, 'documents_manager' FROM users WHERE email = 'preserved@test.com';
        INSERT INTO user_permission_bundle
          SELECT id, 'queue_manager' FROM users WHERE email = 'legacy-staff@test.com';
        INSERT INTO user_permission
          SELECT id, 'course.operate' FROM users WHERE email = 'preserved@test.com';
        INSERT INTO user_permission
          SELECT id, 'score.operate' FROM users WHERE email = 'preserved@test.com';
        INSERT INTO user_permission
          SELECT id, 'applications.manage' FROM users WHERE email = 'preserved@test.com';
        INSERT INTO user_permission
          SELECT id, 'contacts.manage' FROM users WHERE email = 'preserved@test.com';
        INSERT INTO user_permission
          SELECT id, 'entry.manage' FROM users WHERE email = 'preserved@test.com';
        INSERT INTO user_permission
          SELECT id, 'messaging.operate' FROM users WHERE email = 'preserved@test.com';
        INSERT INTO user_permission
          SELECT id, 'audit.view' FROM users WHERE email = 'preserved@test.com';
        INSERT INTO user_permission_bundle
          SELECT id, 'auditor' FROM users WHERE email = 'preserved@test.com';
        INSERT INTO user_permission
          SELECT id, 'queue.manage' FROM users WHERE email = 'legacy-chief@test.com';
        CREATE TABLE ops_display (
          user_id INTEGER PRIMARY KEY REFERENCES users(id),
          description TEXT NOT NULL DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO ops_display (user_id, description, sort_order)
          SELECT id, '기존 연락처', 3 FROM users WHERE email = 'preserved@test.com';
      `);
      legacyDb.close();
      legacyDb = null;

      migratedDb = createAuthApp({ dbPath: legacyPath }).db;
      assert.deepEqual(
        migratedDb.prepare("SELECT email, name, role, affiliation FROM users WHERE email = 'preserved@test.com'").get(),
        { email: 'preserved@test.com', name: 'Preserved', role: 'official', affiliation: '기존 소속' },
      );
      assert.deepEqual(
        migratedDb.prepare('SELECT user_id, description, sort_order FROM ops_display').get(),
        { user_id: 1, description: '기존 연락처', sort_order: 0 },
      );
      assert.deepEqual(migratedDb.pragma('foreign_key_check'), []);
      assert.deepEqual(
        migratedDb.prepare("SELECT email, role FROM users WHERE email LIKE 'legacy-%' ORDER BY email").all(),
        [
          { email: 'legacy-chief@test.com', role: 'official' },
          { email: 'legacy-master@test.com', role: 'official' },
          { email: 'legacy-staff@test.com', role: 'official' },
        ],
      );
      assert.equal(migratedDb.prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'user_permission_bundle'",
      ).get().count, 0);
      assert.deepEqual(
        migratedDb.prepare(`
          SELECT permission_key FROM user_permission
          WHERE user_id = (SELECT id FROM users WHERE email = 'preserved@test.com')
          ORDER BY permission_key
        `).all(),
        [
          { permission_key: 'course.manage' },
          { permission_key: 'documents.manage' },
          { permission_key: 'files.access' },
          { permission_key: 'score.manage' },
        ],
      );
      assert.equal(migratedDb.prepare(`
        SELECT COUNT(*) AS count FROM user_permission
        WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'legacy-%')
      `).get().count, 0);
      assert.throws(
        () => migratedDb.prepare("INSERT INTO users (email, role) VALUES ('retired@test.com', 'master')").run(),
        /CHECK constraint failed/,
      );
    } finally {
      legacyDb?.close();
      migratedDb?.close();
      cleanup(legacyPath);
    }
  });
});

describe('Ops contacts description migration', () => {
  it('adds the description column to an existing ops_display table without losing rows', () => {
    const legacyPath = tmpDbPath();
    let legacyDb;
    let migratedDb;

    try {
      legacyDb = createAuthApp({ dbPath: legacyPath }).db;
      const userId = legacyDb.prepare("INSERT INTO users (email, role, active) VALUES ('legacy-official@test.com', 'official', 1)").run().lastInsertRowid;
      legacyDb.prepare("INSERT INTO ops_display (user_id) VALUES (?)").run(userId);
      legacyDb.exec("ALTER TABLE ops_display DROP COLUMN description");
      legacyDb.close();
      legacyDb = null;

      migratedDb = createAuthApp({ dbPath: legacyPath }).db;
      const columns = migratedDb.prepare("PRAGMA table_info(ops_display)").all().map((column) => column.name);
      assert.ok(columns.includes('description'));
      assert.deepEqual(
        migratedDb.prepare("SELECT user_id, description FROM ops_display WHERE user_id = ?").get(userId),
        { user_id: userId, description: '' },
      );
    } finally {
      legacyDb?.close();
      migratedDb?.close();
      cleanup(legacyPath);
    }
  });
});

describe('Ops contacts ordering migration', () => {
  it('adds sort_order and preserves the previous user ID order', () => {
    const legacyPath = tmpDbPath();
    let legacyDb;
    let migratedDb;

    try {
      legacyDb = createAuthApp({ dbPath: legacyPath }).db;
      const firstId = legacyDb.prepare("INSERT INTO users (email, role, active) VALUES ('legacy-order-1@test.com', 'official', 1)").run().lastInsertRowid;
      const secondId = legacyDb.prepare("INSERT INTO users (email, role, active) VALUES ('legacy-order-2@test.com', 'official', 1)").run().lastInsertRowid;
      legacyDb.prepare("INSERT INTO ops_display (user_id) VALUES (?)").run(secondId);
      legacyDb.prepare("INSERT INTO ops_display (user_id) VALUES (?)").run(firstId);
      legacyDb.exec("ALTER TABLE ops_display DROP COLUMN sort_order");
      legacyDb.prepare("DELETE FROM schema_migrations WHERE name = 'auth.ops_contact_sort_order.v1'").run();
      legacyDb.close();
      legacyDb = null;

      migratedDb = createAuthApp({ dbPath: legacyPath }).db;
      const columns = migratedDb.prepare("PRAGMA table_info(ops_display)").all().map((column) => column.name);
      assert.ok(columns.includes('sort_order'));
      assert.deepEqual(
        migratedDb.prepare("SELECT user_id, sort_order FROM ops_display ORDER BY sort_order").all(),
        [
          { user_id: firstId, sort_order: 0 },
          { user_id: secondId, sort_order: 1 },
        ],
      );
    } finally {
      legacyDb?.close();
      migratedDb?.close();
      cleanup(legacyPath);
    }
  });
});
