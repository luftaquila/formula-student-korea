import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpDbPath, cleanup, setupTestEnv } from '../helpers/test-utils.mjs';
import { createDocumentsApp } from '../../competition/modules/documents/index.mjs';

setupTestEnv();

const require = createRequire(import.meta.resolve('../../competition/modules/documents/index.mjs'));
const Database = require('better-sqlite3');

describe('student_team migration', () => {
  it('migrates legacy email-only PK once and keeps composite PK on restart', () => {
    const legacyPath = tmpDbPath();
    const legacyUploads = path.join(os.tmpdir(), `fsk-test-uploads-${crypto.randomUUID()}`);
    const legacyDb = new Database(legacyPath);
    legacyDb.exec(`
      CREATE TABLE student_team (
        email TEXT PRIMARY KEY,
        team_num INTEGER NOT NULL,
        year INTEGER NOT NULL,
        UNIQUE(team_num, year)
      );
      INSERT INTO student_team (email, team_num, year) VALUES ('legacy@test.com', 7, 2026);
    `);
    legacyDb.close();

    const first = createDocumentsApp({ dbPath: legacyPath, uploadsDir: legacyUploads });
    let info = first.db.prepare("PRAGMA table_info(student_team)").all();
    assert.equal(info.find(c => c.name === 'email').pk, 1);
    assert.equal(info.find(c => c.name === 'year').pk, 2);
    first.db.close();

    const second = createDocumentsApp({ dbPath: legacyPath, uploadsDir: legacyUploads });
    info = second.db.prepare("PRAGMA table_info(student_team)").all();
    assert.equal(info.find(c => c.name === 'email').pk, 1);
    assert.equal(info.find(c => c.name === 'year').pk, 2);
    assert.deepEqual(second.db.prepare("SELECT email, team_num, year FROM student_team").all(), [
      { email: 'legacy@test.com', team_num: 7, year: 2026 },
    ]);
    second.db.close();
    cleanup(legacyPath);
    cleanup(legacyUploads);
  });
});

describe('managed upload startup cleanup', () => {
  it('keeps database-referenced files and removes orphan and temporary files before serving', () => {
    const cleanupPath = tmpDbPath();
    const cleanupUploads = path.join(os.tmpdir(), `fsk-test-uploads-${crypto.randomUUID()}`);
    const first = createDocumentsApp({ dbPath: cleanupPath, uploadsDir: cleanupUploads });
    const sessionId = first.db.prepare(`
      INSERT INTO session (name, notice, start_at, end_at, late_end_at, max_file_size, allowed_extensions, created_by, year, created_at)
      VALUES ('cleanup', '', '2020-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '', 1000, '', 'test', 2026, '2026-01-01T00:00:00.000Z')
    `).run().lastInsertRowid;
    first.db.prepare("INSERT INTO session_team (session_id, team_num) VALUES (?, 1)").run(sessionId);
    const submissionId = first.db.prepare(`
      INSERT INTO submission (session_id, team_num, submitted_by, started_at, submitted_at, is_late, storage_dir, attempt_no)
      VALUES (?, 1, 'test', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 0, ?, 1)
    `).run(sessionId, `${sessionId}/team-1/1`).lastInsertRowid;
    first.db.prepare(`
      INSERT INTO submission_file (submission_id, original_name, stored_name, size, mime_type)
      VALUES (?, 'kept.txt', 'kept.txt', 4, 'text/plain')
    `).run(submissionId);
    const referenced = path.join(cleanupUploads, String(sessionId), 'team-1', '1', 'kept.txt');
    const orphan = path.join(cleanupUploads, 'orphan.txt');
    const temporary = path.join(cleanupUploads, '_tmp', 'partial.upload');
    fs.mkdirSync(path.dirname(referenced), { recursive: true });
    fs.writeFileSync(referenced, 'kept');
    fs.writeFileSync(orphan, 'orphan');
    fs.writeFileSync(temporary, 'partial');
    first.db.close();

    const second = createDocumentsApp({ dbPath: cleanupPath, uploadsDir: cleanupUploads });
    assert.equal(fs.existsSync(referenced), true);
    assert.equal(fs.existsSync(orphan), false);
    assert.equal(fs.existsSync(temporary), false);
    second.db.close();
    cleanup(cleanupPath);
    fs.rmSync(cleanupUploads, { recursive: true, force: true });
  });

  it('fails startup when a database-referenced upload is missing', () => {
    const cleanupPath = tmpDbPath();
    const cleanupUploads = path.join(os.tmpdir(), `fsk-test-uploads-${crypto.randomUUID()}`);
    const first = createDocumentsApp({ dbPath: cleanupPath, uploadsDir: cleanupUploads });
    const sessionId = first.db.prepare(`
      INSERT INTO session (name, notice, start_at, end_at, late_end_at, max_file_size, allowed_extensions, created_by, year, created_at)
      VALUES ('missing', '', '2020-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '', 1000, '', 'test', 2026, '2026-01-01T00:00:00.000Z')
    `).run().lastInsertRowid;
    const submissionId = first.db.prepare(`
      INSERT INTO submission (session_id, team_num, submitted_by, started_at, submitted_at, is_late, storage_dir, attempt_no)
      VALUES (?, 1, 'test', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 0, ?, 1)
    `).run(sessionId, `${sessionId}/team-1/1`).lastInsertRowid;
    first.db.prepare(`
      INSERT INTO submission_file (submission_id, original_name, stored_name, size, mime_type)
      VALUES (?, 'missing.txt', 'missing.txt', 7, 'text/plain')
    `).run(submissionId);
    first.db.close();

    assert.throws(
      () => createDocumentsApp({ dbPath: cleanupPath, uploadsDir: cleanupUploads }),
      /managed upload cleanup failed/,
    );
    cleanup(cleanupPath);
    fs.rmSync(cleanupUploads, { recursive: true, force: true });
  });

  it('fails before cleanup when a submission storage directory normalizes to the upload root', () => {
    const cleanupPath = tmpDbPath();
    const cleanupUploads = path.join(os.tmpdir(), `fsk-test-uploads-${crypto.randomUUID()}`);
    const first = createDocumentsApp({
      dbPath: cleanupPath, uploadsDir: cleanupUploads, enableNotificationScheduler: false,
    });
    const sessionId = Number(first.db.prepare(`
      INSERT INTO session (name, notice, start_at, end_at, late_end_at, max_file_size, allowed_extensions, created_by, year, created_at)
      VALUES ('root path', '', '2020-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '', 1000, '', 'test', 2026, '2026-01-01T00:00:00.000Z')
    `).run().lastInsertRowid);
    first.db.prepare(`
      INSERT INTO submission (session_id, team_num, submitted_by, submitted_at, storage_dir)
      VALUES (?, 1, 'test', '2026-01-01T00:00:00.000Z', '.')
    `).run(sessionId);
    first.db.close();
    const marker = path.join(cleanupUploads, 'must-remain.txt');
    fs.writeFileSync(marker, 'kept');
    const secondDb = new Database(cleanupPath);

    try {
      assert.throws(
        () => createDocumentsApp({
          db: secondDb, uploadsDir: cleanupUploads, enableNotificationScheduler: false,
        }),
        /managed upload cleanup failed: submission storage path escapes the uploads directory/,
      );
      assert.equal(fs.readFileSync(marker, 'utf8'), 'kept');
    } finally {
      secondDb.close();
      cleanup(cleanupPath);
      fs.rmSync(cleanupUploads, { recursive: true, force: true });
    }
  });

  it('fails before cleanup when a zero-file submission storage directory is only a vertical tab', () => {
    const cleanupPath = tmpDbPath();
    const cleanupUploads = path.join(os.tmpdir(), `fsk-test-uploads-${crypto.randomUUID()}`);
    const first = createDocumentsApp({
      dbPath: cleanupPath, uploadsDir: cleanupUploads, enableNotificationScheduler: false,
    });
    const sessionId = Number(first.db.prepare(`
      INSERT INTO session (name, notice, start_at, end_at, late_end_at, max_file_size, allowed_extensions, created_by, year, created_at)
      VALUES ('blank path', '', '2020-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '', 1000, '', 'test', 2026, '2026-01-01T00:00:00.000Z')
    `).run().lastInsertRowid);
    first.db.prepare(`
      INSERT INTO submission (session_id, team_num, submitted_by, submitted_at, storage_dir)
      VALUES (?, 1, 'test', '2026-01-01T00:00:00.000Z', ?)
    `).run(sessionId, '\u000b');
    first.db.close();
    const marker = path.join(cleanupUploads, 'must-remain.txt');
    fs.writeFileSync(marker, 'kept');
    const secondDb = new Database(cleanupPath);

    try {
      assert.throws(
        () => createDocumentsApp({
          db: secondDb, uploadsDir: cleanupUploads, enableNotificationScheduler: false,
        }),
        /managed upload cleanup failed: submission .* has no canonical storage directory/,
      );
      assert.equal(fs.readFileSync(marker, 'utf8'), 'kept');
    } finally {
      secondDb.close();
      cleanup(cleanupPath);
      fs.rmSync(cleanupUploads, { recursive: true, force: true });
    }
  });

  it('fails before touching an uploads root that is a symbolic link', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fsk-upload-root-link-'));
    const outside = path.join(root, 'outside');
    const linkedUploads = path.join(root, 'uploads');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'must-remain.txt'), 'outside');
    fs.symlinkSync(outside, linkedUploads, 'dir');
    const linkedDb = new Database(':memory:');
    try {
      assert.throws(
        () => createDocumentsApp({ db: linkedDb, uploadsDir: linkedUploads, enableNotificationScheduler: false }),
        /managed upload cleanup failed: uploads directory path contains a symbolic link/,
      );
      assert.equal(fs.readFileSync(path.join(outside, 'must-remain.txt'), 'utf8'), 'outside');
      assert.equal(fs.existsSync(path.join(outside, '_tmp')), false);
    } finally {
      linkedDb.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails before touching an uploads root beneath a symbolic-link ancestor', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fsk-upload-ancestor-link-'));
    const realParent = path.join(root, 'real-parent');
    const linkedParent = path.join(root, 'linked-parent');
    const realUploads = path.join(realParent, 'uploads');
    const linkedUploads = path.join(linkedParent, 'uploads');
    const marker = path.join(realUploads, 'must-remain.txt');
    fs.mkdirSync(realUploads, { recursive: true });
    fs.writeFileSync(marker, 'outside');
    fs.symlinkSync(realParent, linkedParent, 'dir');
    const linkedDb = new Database(':memory:');
    try {
      assert.throws(
        () => createDocumentsApp({ db: linkedDb, uploadsDir: linkedUploads, enableNotificationScheduler: false }),
        /managed upload cleanup failed: uploads directory path contains a symbolic link/,
      );
      assert.equal(fs.readFileSync(marker, 'utf8'), 'outside');
      assert.equal(fs.existsSync(path.join(realUploads, '_tmp')), false);
    } finally {
      linkedDb.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed on an intermediate symbolic link in a referenced upload path', () => {
    const cleanupPath = tmpDbPath();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fsk-upload-parent-link-'));
    const cleanupUploads = path.join(root, 'uploads');
    const outside = path.join(root, 'outside');
    const first = createDocumentsApp({
      dbPath: cleanupPath, uploadsDir: cleanupUploads, enableNotificationScheduler: false,
    });
    const sessionId = Number(first.db.prepare(`
      INSERT INTO session (name, notice, start_at, end_at, late_end_at, max_file_size, allowed_extensions, created_by, year, created_at)
      VALUES ('linked', '', '2020-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '', 1000, '', 'test', 2026, '2026-01-01T00:00:00.000Z')
    `).run().lastInsertRowid);
    const storageDir = `${sessionId}/team-1/1`;
    const submissionId = Number(first.db.prepare(`
      INSERT INTO submission (session_id, team_num, submitted_by, submitted_at, storage_dir)
      VALUES (?, 1, 'test', '2026-01-01T00:00:00.000Z', ?)
    `).run(sessionId, storageDir).lastInsertRowid);
    first.db.prepare(`
      INSERT INTO submission_file (submission_id, original_name, stored_name, size)
      VALUES (?, 'kept.txt', 'kept.txt', 4)
    `).run(submissionId);
    first.db.close();

    const outsideFile = path.join(outside, 'team-1', '1', 'kept.txt');
    fs.mkdirSync(path.dirname(outsideFile), { recursive: true });
    fs.writeFileSync(outsideFile, 'kept');
    fs.symlinkSync(outside, path.join(cleanupUploads, String(sessionId)), 'dir');
    const secondDb = new Database(cleanupPath);
    try {
      assert.throws(
        () => createDocumentsApp({ db: secondDb, uploadsDir: cleanupUploads, enableNotificationScheduler: false }),
        /referenced upload path contains a symbolic link/,
      );
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'kept');
      assert.equal(fs.lstatSync(path.join(cleanupUploads, String(sessionId))).isSymbolicLink(), true);
    } finally {
      secondDb.close();
      cleanup(cleanupPath);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('recovers after a process exits between the final file move and metadata commit', () => {
    const crashPath = tmpDbPath();
    const crashUploads = path.join(os.tmpdir(), `fsk-test-uploads-${crypto.randomUUID()}`);
    const helper = path.resolve('tests/documents/fixtures/crash-after-upload-move.mjs');
    const child = spawnSync(process.execPath, [helper, crashPath, crashUploads], {
      cwd: path.resolve('.'),
      encoding: 'utf8',
      env: { ...process.env },
    });
    assert.equal(child.status, 77, `${child.stdout}\n${child.stderr}`);

    const crashedDb = new Database(crashPath);
    assert.equal(crashedDb.prepare('SELECT COUNT(*) AS count FROM submission').get().count, 0);
    crashedDb.close();
    assert.equal(
      fs.existsSync(path.join(crashUploads, '1', 'team-1', '1')),
      true,
      'the crash fixture must leave the moved directory as an unreferenced orphan',
    );

    const restarted = createDocumentsApp({
      dbPath: crashPath,
      uploadsDir: crashUploads,
      enableNotificationScheduler: false,
      teamStore: {
        moduleEntries: () => ({ 1: { id: 1, num: 1, univ: 'Crash U', team: 'Crash T', active: true } }),
        getByNumber: () => ({ id: 1 }),
      },
    });
    assert.equal(restarted.db.prepare('SELECT COUNT(*) AS count FROM submission').get().count, 0);
    assert.equal(fs.existsSync(path.join(crashUploads, '1')), false);
    restarted.db.close();
    cleanup(crashPath);
    fs.rmSync(crashUploads, { recursive: true, force: true });
  });
});
