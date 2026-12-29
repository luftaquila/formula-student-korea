import { startTestApp, makeAuthCookie, setupTestEnv } from '../helpers/test-utils.mjs';
import { createAuthApp } from '../../auth/index.mjs';

setupTestEnv();
process.env.ADMIN_EMAIL = 'admin@test.com';
process.env.GOOGLE_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';

export const adminCookie = makeAuthCookie({ email: 'admin@test.com', name: 'Admin', role: 'admin' });
export const officialCookie = makeAuthCookie({ email: 'official@test.com', name: 'Official', role: 'official' });
export const studentCookie = makeAuthCookie({ email: 'student@test.com', name: 'Student', role: 'student' });

export function startAuth() {
  return startTestApp(createAuthApp, {}, {
    initialize({ db }) {
      const add = db.prepare("INSERT INTO users (email, role, active) VALUES (?, ?, 1)");
      add.run('official@test.com', 'official');
      add.run('student@test.com', 'student');
    },
  });
}
