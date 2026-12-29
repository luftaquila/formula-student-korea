import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const express = require('../../auth/node_modules/express');

import {
  TEST_SECRET,
  TEST_INTERNAL_SECRET,
  makeAuthCookie,
  createClient,
  startServer,
  stopServer,
  setupTestEnv,
  TRUST_JWT,
} from '../helpers/test-utils.mjs';

setupTestEnv();

import {
  createJWT,
  createApp,
  createCachedValidator,
  createDbRun,
  isSecureConnection,
  formatCookieOpts,
  createSecretChecker,
  isEnvEnabled,
} from '../../shared/server/express-setup.mjs';
import { access } from '../../shared/common/access-control.js';

// ─── isEnvEnabled ─────────────────────────────────────────────────────────
describe('isEnvEnabled', () => {
  it('treats "1"/"true"/"yes"/"on" (any case) as enabled', () => {
    for (const v of ['1', 'true', 'TRUE', 'True', 'yes', 'YES', 'on', 'ON', '  true  ']) {
      assert.equal(isEnvEnabled(v), true, `"${v}" should be enabled`);
    }
  });

  it('treats "false"/"0"/""/undefined/null as disabled', () => {
    for (const v of ['false', 'FALSE', '0', 'no', 'off', '', ' ', undefined, null]) {
      assert.equal(isEnvEnabled(v), false, `${JSON.stringify(v)} should be disabled`);
    }
  });
});

// ─── createJWT ──────────────────────────────────────────────────────────
describe('createJWT', () => {
  it('creates a valid JWT that can be decoded', () => {
    const token = createJWT({ email: 'a@b.com', name: 'A', role: 'admin' }, TEST_SECRET);
    const parts = token.split('.');
    assert.equal(parts.length, 3);

    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    assert.equal(payload.email, 'a@b.com');
    assert.equal(payload.role, 'admin');
    assert.ok(payload.exp > Math.floor(Date.now() / 1000));
  });

  it('creates an expired token when expiresInSec is negative', () => {
    const token = createJWT({ email: 'a@b.com', name: 'A', role: 'admin' }, TEST_SECRET, -1);
    const parts = token.split('.');
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    assert.ok(payload.exp <= Math.floor(Date.now() / 1000));
  });
});

// ─── createDbRun ────────────────────────────────────────────────────────
describe('createDbRun', () => {
  const dbRun = createDbRun();

  it('returns success with result on normal execution', () => {
    const res = dbRun(() => 42);
    assert.deepEqual(res, { success: true, result: 42 });
  });

  it("classifies database failures independently of the localized message", t => {
    const errors = t.mock.method(console, "error", () => {});
    for (const [code, kind, status] of [
      ["SQLITE_CONSTRAINT_PRIMARYKEY", "duplicate", 400], ["SQLITE_CONSTRAINT_UNIQUE", "duplicate", 400],
      ["SQLITE_CONSTRAINT_FOREIGNKEY", "foreign_key", 500], ["SQLITE_CONSTRAINT_CHECK", "check", 500],
      ["SQLITE_BUSY", "transient", 500], ["SQLITE_LOCKED", "transient", 500], ["SQLITE_ERROR", "database", 500],
    ]) {
      const result = dbRun(() => { throw Object.assign(new Error("internal UNIQUE sentinel"), { code }); });
      assert.deepEqual([result.code, result.kind, result.status], [code, kind, status]);
      assert.doesNotMatch(result.error, /sentinel/);
      assert.equal(result.internalError, "internal UNIQUE sentinel");
    }
    assert.equal(errors.mock.calls.length, 0);
  });

  it('returns 400 on SQLITE_CONSTRAINT_PRIMARYKEY', () => {
    const res = dbRun(() => {
      const e = new Error('PK violation');
      e.code = 'SQLITE_CONSTRAINT_PRIMARYKEY';
      throw e;
    });
    assert.equal(res.success, false);
    assert.equal(res.status, 400);
  });

  it('returns 400 on SQLITE_CONSTRAINT_UNIQUE', () => {
    const res = dbRun(() => {
      const e = new Error('UNIQUE violation');
      e.code = 'SQLITE_CONSTRAINT_UNIQUE';
      throw e;
    });
    assert.equal(res.success, false);
    assert.equal(res.status, 400);
  });

  it('passes through custom error with status and message', () => {
    const res = dbRun(() => {
      throw { status: 409, message: 'Conflict' };
    });
    assert.equal(res.success, false);
    assert.equal(res.status, 409);
    assert.equal(res.error, 'Conflict');
  });

  it('returns 500 on generic error', () => {
    const res = dbRun(() => {
      throw new Error('something broke');
    });
    assert.equal(res.success, false);
    assert.equal(res.status, 500);
  });

  // ─── internalError: 로거 전용 원인 필드 ───────────────────────────────
  // 클라이언트에는 새니타이즈된 error만 내보내고, 핸들러는 internalError로
  // 실제 원인(SQLITE_BUSY 등)을 감사 로그에 남길 수 있어야 한다.

  it('500 branch exposes the original message as internalError for coded errors', () => {
    const res = dbRun(() => {
      const e = new Error('database is locked');
      e.code = 'SQLITE_BUSY';
      throw e;
    });
    assert.equal(res.success, false);
    assert.equal(res.status, 500);
    assert.equal(res.error, '서버 오류가 발생했습니다.');
    assert.equal(res.internalError, 'database is locked');
  });

  it('500 branch falls back to e.message as internalError when there is no code', () => {
    const res = dbRun(() => {
      throw new Error('something broke');
    });
    assert.equal(res.status, 500);
    assert.equal(res.internalError, 'something broke');
  });

  it('constraint branches retain the original error for logging', () => {
    const res = dbRun(() => {
      const e = new Error('UNIQUE violation');
      e.code = 'SQLITE_CONSTRAINT_UNIQUE';
      throw e;
    });
    assert.equal(res.success, false);
    assert.equal(res.internalError, 'UNIQUE violation');
  });

  it('app-thrown {status, message} errors retain their message for logging', () => {
    const res = dbRun(() => {
      throw { status: 404, message: '없는 항목입니다.' };
    });
    assert.equal(res.success, false);
    assert.equal(res.status, 404);
    assert.equal(res.error, '없는 항목입니다.');
    assert.equal(res.internalError, '없는 항목입니다.');
  });
});

// ─── isSecureConnection ─────────────────────────────────────────────────
describe('isSecureConnection', () => {
  it('returns true when x-forwarded-proto is https', () => {
    const req = { headers: { 'x-forwarded-proto': 'https' }, protocol: 'http' };
    assert.equal(isSecureConnection(req), true);
  });

  it('returns false when x-forwarded-proto is http', () => {
    const req = { headers: { 'x-forwarded-proto': 'http' }, protocol: 'http' };
    assert.equal(isSecureConnection(req), false);
  });

  it('falls back to req.protocol when header absent', () => {
    const req = { headers: {}, protocol: 'https' };
    assert.equal(isSecureConnection(req), true);
  });

  it('returns false for plain http without header', () => {
    const req = { headers: {}, protocol: 'http' };
    assert.equal(isSecureConnection(req), false);
  });
});

// ─── formatCookieOpts ───────────────────────────────────────────────────
describe('formatCookieOpts', () => {
  it('includes Secure flag when isSecure is true', () => {
    const opts = formatCookieOpts(3600, true);
    assert.ok(opts.includes('Secure'));
    assert.ok(opts.includes('Max-Age=3600'));
    assert.ok(opts.includes('Path=/'));
    assert.ok(opts.includes('SameSite=Lax'));
  });

  it('omits Secure flag when isSecure is false', () => {
    const opts = formatCookieOpts(3600, false);
    assert.ok(!opts.includes('Secure'));
    assert.ok(opts.includes('Max-Age=3600'));
  });
});

// ─── Cookie parsing & Auth middleware (via createApp) ───────────────────
describe('createApp auth middleware', () => {
  let server, client, baseUrl;
  const securityWarnings = [];

  // Track validateUser calls
  let validateUserResult = { valid: true, role: null };
  const validateUser = async (email) => {
    if (typeof validateUserResult === 'function') return validateUserResult(email);
    return validateUserResult;
  };

  before(async () => {
    // validateUserCacheTtl: 0 — 이 스위트는 요청 사이에 validateUserResult를 바꿔가며
    // 미들웨어 시맨틱을 검증하므로 캐시가 끼면 직전 테스트의 유효 결과가 새어 들어온다.
    // 캐시 자체는 아래 'validateUser cache' 스위트가 전담한다.
    const app = createApp({
      express,
      validateUser,
      validateUserCacheTtl: 0,
      logger: {
        warn: (req, action, detail, target) => securityWarnings.push({ action, detail, target }),
      },
    }, (req) => {
      if (req.path === '/public') return null;
      if (req.path === '/internal') return access.internal;
      if (req.path === '/admin' || req.path === '/api/admin') return 'admin';
      if (req.path === '/official' || req.path === '/api/official') return 'official';
      if (req.path.startsWith('/api/')) return 'student';
      return 'student';
    });
    app.get('/public', (req, res) => res.json({ user: req.user?.email || null }));
    app.get('/admin', (req, res) => res.json({ user: req.user.email }));
    app.get('/internal', (req, res) => res.json({ user: req.user.email }));
    app.get('/official', (req, res) => res.json({ user: req.user.email }));
    app.get('/student', (req, res) => res.json({ user: req.user.email }));
    app.get('/api/admin', (req, res) => res.json({ user: req.user.email }));
    app.get('/api/student', (req, res) => res.json({ user: req.user.email }));

    const started = await startServer(app);
    server = started.server;
    baseUrl = started.baseUrl;
    client = createClient(baseUrl);
  });

  after(async () => {
    if (server) await stopServer(server);
  });

  it('refuses a request that carries both a human and a device cookie', async () => {
    validateUserResult = { valid: true, role: 'admin' };
    const cookie = `${makeAuthCookie({ email: 'user@test.com', name: 'User', role: 'admin' })}; fsk_device=some-device-token`;
    const res = await client.get('/api/admin', { cookie });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).code, 'AMBIGUOUS_PRINCIPAL');
    // Public routes still answer, with no principal attached.
    const pub = await client.get('/public', { cookie });
    assert.equal(pub.status, 200);
    assert.equal((await pub.json()).user, null);
  });

  // Cookie parsing
  it('parses valid cookies', async () => {
    validateUserResult = { valid: true, role: null };
    const cookie = makeAuthCookie({ email: 'user@test.com', name: 'User', role: 'admin' });
    const res = await client.get('/admin', { cookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.user, 'user@test.com');
  });

  it('handles malformed percent-encoding in cookies gracefully', async () => {
    validateUserResult = { valid: true, role: null };
    const cookie = makeAuthCookie({ email: 'user@test.com', name: 'User', role: 'admin' });
    // Add a malformed cookie alongside the valid one
    const res = await client.get('/admin', { cookie: `bad=%E0%A4; ${cookie}` });
    assert.equal(res.status, 200);
  });

  it('handles empty cookie header', async () => {
    const res = await client.get('/public', { headers: { Cookie: '' } });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.user, null);
  });

  // Auth: public endpoint
  it('public endpoint accessible without auth', async () => {
    const res = await client.get('/public');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.user, null);
  });

  // Auth: no auth on protected API endpoint
  it('protected API endpoint without auth returns 401', async () => {
    const res = await client.get('/api/student');
    assert.equal(res.status, 401);
  });

  // Auth: no auth on protected SPA page redirects to landing
  it('protected SPA page without auth redirects to /', async () => {
    const res = await fetch(`${baseUrl}/student`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');
  });

  // Auth: valid JWT
  it('valid JWT authenticates successfully', async () => {
    validateUserResult = { valid: true, role: null };
    const cookie = makeAuthCookie({ email: 'user@test.com', name: 'User', role: 'student' });
    const res = await client.get('/student', { cookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.user, 'user@test.com');
  });

  // Auth: expired JWT
  it('expired JWT returns 401 on API endpoint', async () => {
    const expired = createJWT({ email: 'user@test.com', name: 'User', role: 'student' }, TEST_SECRET, -1);
    const res = await client.get('/api/student', { cookie: `fsk_session=${expired}` });
    assert.equal(res.status, 401);
  });

  // Auth: insufficient role
  it('student cannot access admin API endpoint (403)', async () => {
    validateUserResult = { valid: true, role: null };
    const cookie = makeAuthCookie({ email: 'user@test.com', name: 'User', role: 'student' });
    const res = await client.get('/api/admin', { cookie });
    assert.equal(res.status, 403);
  });

  // Auth: insufficient role on SPA page redirects
  it('student accessing admin SPA page redirects to /', async () => {
    validateUserResult = { valid: true, role: null };
    const cookie = makeAuthCookie({ email: 'user@test.com', name: 'User', role: 'student' });
    const res = await fetch(`${baseUrl}/admin`, { redirect: 'manual', headers: { Cookie: cookie } });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');
  });

  // Auth: a token with an unknown role does not establish a human principal.
  it('invalid role not in VALID_ROLES returns 401 on API endpoint', async () => {
    validateUserResult = { valid: true, role: null };
    const cookie = makeAuthCookie({ email: 'user@test.com', name: 'User', role: 'superuser' });
    const res = await client.get('/api/student', { cookie });
    assert.equal(res.status, 401);
  });

  // Auth: X-Internal-Service header
  it('X-Internal-Service header authenticates only for internal routes', async () => {
    const res = await client.get('/internal', {
      headers: { 'X-Internal-Service': TEST_INTERNAL_SECRET },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.user, 'internal');

    const adminRes = await client.get('/api/admin', {
      headers: { 'X-Internal-Service': TEST_INTERNAL_SECRET },
    });
    assert.equal(adminRes.status, 403);
  });

  it('wrong X-Internal-Service header is explicitly rejected with 403', async () => {
    const res = await client.get('/admin', {
      headers: { 'X-Internal-Service': 'wrong-secret' },
    });
    assert.equal(res.status, 403);
    assert.deepEqual(securityWarnings.at(-1), {
      action: 'auth.internal_secret_rejected',
      detail: { reason: 'secret_mismatch', method: 'GET', path: '/admin' },
      target: '/admin',
    });
  });

  // Auth: validateUser returning invalid
  it('validateUser returning {valid:false} clears cookies and returns 401', async () => {
    validateUserResult = { valid: false, role: null };
    const cookie = makeAuthCookie({ email: 'gone@test.com', name: 'Gone', role: 'student' });
    const res = await client.get('/api/student', { cookie });
    assert.equal(res.status, 401);
    // Check that Set-Cookie is present to clear the session
    const setCookie = res.headers.get('set-cookie');
    assert.ok(setCookie, 'should have Set-Cookie header');
    assert.ok(setCookie.includes('Max-Age=0'), 'should clear cookie with Max-Age=0');
  });

  // Transient auth outage (5xx/network) must deny the request (fail-close) but
  // preserve the session cookie so recovery doesn't force everyone to re-OAuth.
  it('validateUser transient failure returns 401 but does NOT clear the session cookie', async () => {
    validateUserResult = { valid: false, role: null, transient: true };
    const cookie = makeAuthCookie({ email: 'user@test.com', name: 'User', role: 'student' });
    const res = await client.get('/api/student', { cookie });
    assert.equal(res.status, 401);
    const setCookie = res.headers.get('set-cookie');
    assert.ok(!setCookie || !setCookie.includes('Max-Age=0'), 'transient failure must not clear cookies');
  });

  // Auth: validateUser returning changed role
  it('validateUser returning changed role updates cookie', async () => {
    validateUserResult = { valid: true, role: 'official' };
    const cookie = makeAuthCookie({ email: 'user@test.com', name: 'User', role: 'student' });
    // Access an endpoint that both human roles can access.
    const res = await client.get('/official', { cookie });
    assert.equal(res.status, 200);
    // Should have a Set-Cookie with updated role
    const setCookie = res.headers.get('set-cookie');
    assert.ok(setCookie, 'should have Set-Cookie header for role update');
    assert.ok(setCookie.includes('fsk_session='), 'should include new session token');
  });

  // Sliding session: refresh happens at most once per day, keyed on token age (iat)
  it('sliding session refreshes token when issued more than a day ago', async () => {
    validateUserResult = { valid: true, role: null };
    // Backdate iat by 2 days (explicit iat wins over createJWT's default)
    const now = Math.floor(Date.now() / 1000);
    const aged = createJWT(
      { email: 'user@test.com', name: 'User', role: 'admin', iat: now - 2 * 24 * 3600 },
      TEST_SECRET,
    );
    const res = await client.get('/admin', { cookie: `fsk_session=${aged}` });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get('set-cookie');
    assert.ok(setCookie, 'should have Set-Cookie for sliding session');
    assert.ok(setCookie.includes('fsk_session='), 'should include refreshed session token');
  });

  it('sliding session does NOT re-sign a token issued less than a day ago', async () => {
    validateUserResult = { valid: true, role: null };
    const fresh = createJWT({ email: 'user@test.com', name: 'User', role: 'admin' }, TEST_SECRET);
    const res = await client.get('/admin', { cookie: `fsk_session=${fresh}` });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('set-cookie'), null, 'fresh token must not trigger a re-sign');
  });

  // ─── Path canonicalization: gate must not be slipped by case / trailing slash ──
  // Express routing is case-insensitive and trailing-slash-insensitive, so
  // `/API/admin` and `/api/admin/` reach the `/api/admin` handler. The gate
  // compares req.path, so without canonicalization those variants fall through
  // to the weaker default role (here 'student') and bypass the admin gate.
  it('uppercase path prefix cannot bypass the admin gate', async () => {
    validateUserResult = { valid: true, role: null };
    const cookie = makeAuthCookie({ email: 'u@test.com', name: 'U', role: 'student' });
    const res = await client.get('/API/admin', { cookie });
    assert.equal(res.status, 403);
  });

  it('mixed-case path prefix cannot bypass the admin gate', async () => {
    validateUserResult = { valid: true, role: null };
    const cookie = makeAuthCookie({ email: 'u@test.com', name: 'U', role: 'student' });
    const res = await client.get('/Api/Admin', { cookie });
    assert.equal(res.status, 403);
  });

  it('trailing slash cannot bypass the admin gate', async () => {
    validateUserResult = { valid: true, role: null };
    const cookie = makeAuthCookie({ email: 'u@test.com', name: 'U', role: 'student' });
    const res = await client.get('/api/admin/', { cookie });
    assert.equal(res.status, 403);
  });

  it('uppercase public path still resolves as public (canonicalization must not over-gate)', async () => {
    const res = await client.get('/PUBLIC');
    assert.equal(res.status, 200);
  });
});

// ─── createCachedValidator ──────────────────────────────────────────────
describe('createCachedValidator', () => {
  const counting = (results) => {
    let calls = 0;
    const fn = async (email) => {
      calls++;
      const r = results[Math.min(calls - 1, results.length - 1)];
      if (r instanceof Error) throw r;
      return r;
    };
    fn.calls = () => calls;
    return fn;
  };

  it('caches a positive result for the TTL', async () => {
    const inner = counting([{ valid: true, role: 'admin' }]);
    const validate = createCachedValidator(inner, 5000);
    assert.deepEqual(await validate('a@t.co'), { valid: true, role: 'admin' });
    assert.deepEqual(await validate('a@t.co'), { valid: true, role: 'admin' });
    assert.equal(inner.calls(), 1);
  });

  it('re-validates after the TTL expires', async () => {
    const inner = counting([{ valid: true, role: 'admin' }, { valid: true, role: 'student' }]);
    const validate = createCachedValidator(inner, 20);
    assert.equal((await validate('a@t.co')).role, 'admin');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await validate('a@t.co')).role, 'student');
    assert.equal(inner.calls(), 2);
  });

  it('does NOT cache a definitive-invalid (404) result', async () => {
    const inner = counting([{ valid: false, role: null }, { valid: false, role: null }]);
    const validate = createCachedValidator(inner, 5000);
    await validate('gone@t.co');
    await validate('gone@t.co');
    assert.equal(inner.calls(), 2);
  });

  it('does NOT cache a transient failure', async () => {
    const inner = counting([{ valid: false, role: null, transient: true }, { valid: true, role: 'admin' }]);
    const validate = createCachedValidator(inner, 5000);
    assert.equal((await validate('a@t.co')).valid, false);
    assert.equal((await validate('a@t.co')).valid, true);
    assert.equal(inner.calls(), 2);
  });

  it('does NOT cache a thrown error and propagates it to all concurrent callers', async () => {
    const inner = counting([new Error('db down'), { valid: true, role: 'admin' }]);
    const validate = createCachedValidator(inner, 5000);
    const [r1, r2] = await Promise.allSettled([validate('a@t.co'), validate('a@t.co')]);
    assert.equal(r1.status, 'rejected');
    assert.equal(r2.status, 'rejected');
    assert.equal(inner.calls(), 1); // 병합된 한 번의 호출이 둘 다에게 전파
    assert.equal((await validate('a@t.co')).valid, true); // 예외는 캐시되지 않음
  });

  it('coalesces concurrent validations of the same email into one inner call', async () => {
    let resolveInner;
    let calls = 0;
    const inner = () => {
      calls++;
      return new Promise((r) => { resolveInner = r; });
    };
    const validate = createCachedValidator(inner, 5000);
    const p1 = validate('a@t.co');
    const p2 = validate('a@t.co');
    resolveInner({ valid: true, role: 'chief' });
    assert.equal((await p1).role, 'chief');
    assert.equal((await p2).role, 'chief');
    assert.equal(calls, 1);
  });

  it('invalidate(email) drops the cached entry', async () => {
    const inner = counting([{ valid: true, role: 'admin' }, { valid: false, role: null }]);
    const validate = createCachedValidator(inner, 5000);
    await validate('a@t.co');
    validate.invalidate('a@t.co');
    assert.equal((await validate('a@t.co')).valid, false);
    assert.equal(inner.calls(), 2);
  });

  it('recovers after a synchronous validator failure and shares it only with current callers', async () => {
    let calls = 0;
    const validate = createCachedValidator(() => {
      if (++calls === 1) throw new Error('temporarily offline');
      return { valid: true, role: 'student' };
    });
    const first = await Promise.allSettled([validate('a@t.co'), validate('a@t.co')]);
    assert.deepEqual(first.map(r => r.status), ['rejected', 'rejected']);
    assert.equal((await validate('a@t.co')).valid, true);
    assert.equal(calls, 2);
  });

  it('does not reinsert a grant invalidated during validation', async () => {
    const pending = Promise.withResolvers();
    let calls = 0;
    const validate = createCachedValidator(() => {
      if (++calls === 1) return pending.promise;
      return { valid: false };
    });
    const previous = validate('a@t.co');
    validate.invalidate('a@t.co');
    const current = validate('a@t.co');
    pending.resolve({ valid: true, role: 'admin' });
    await previous;
    assert.equal((await current).valid, false);
    assert.equal((await validate('a@t.co')).valid, false);
    assert.equal(calls, 3);
  });

  it('evicts when the entry cap is reached', async () => {
    const inner = async () => ({ valid: true, role: null });
    const validate = createCachedValidator(inner, 5000, 2);
    await validate('a@t.co');
    await validate('b@t.co');
    await validate('c@t.co'); // 캡 도달 → 최고령(a) 축출
    let calls = 0;
    const probe = createCachedValidator(async () => { calls++; return { valid: true, role: null }; }, 5000, 2);
    await probe('x@t.co');
    await probe('x@t.co');
    assert.equal(calls, 1);
  });
});

describe('createApp validateUser caching integration', () => {
  it('keeps the account name and exposes the authoritative real name separately', async () => {
    const app = createApp({
      express,
      validateUser: async () => ({ valid: true, role: 'student', realname: 'Real Name' }),
      validateUserCacheTtl: 0,
    }, () => 'student');
    app.get('/api/identity', (req, res) => res.json({ name: req.user.name, realname: req.user.realname }));
    const { server, baseUrl } = await startServer(app);
    try {
      const client = createClient(baseUrl);
      const cookie = makeAuthCookie({ email: 'identity@test.com', name: 'Account Name', role: 'student' });
      const response = await client.get('/api/identity', { cookie });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { name: 'Account Name', realname: 'Real Name' });
    } finally {
      await stopServer(server);
    }
  });

  it('wraps the validator with a cache by default (one inner call for two requests)', async () => {
    let calls = 0;
    const app = createApp({
      express,
      validateUser: async () => { calls++; return { valid: true, role: null }; },
    }, () => 'student');
    app.get('/api/x', (req, res) => res.json({ ok: true }));
    const { server, baseUrl } = await startServer(app);
    try {
      const client = createClient(baseUrl);
      const cookie = makeAuthCookie({ email: 'c@t.co', name: 'C', role: 'student' });
      assert.equal((await client.get('/api/x', { cookie })).status, 200);
      assert.equal((await client.get('/api/x', { cookie })).status, 200);
      assert.equal(calls, 1);
    } finally {
      await stopServer(server);
    }
  });

  it('validateUserCacheTtl: 0 disables the cache', async () => {
    let calls = 0;
    const app = createApp({
      express,
      validateUser: async () => { calls++; return { valid: true, role: null }; },
      validateUserCacheTtl: 0,
    }, () => 'student');
    app.get('/api/x', (req, res) => res.json({ ok: true }));
    const { server, baseUrl } = await startServer(app);
    try {
      const client = createClient(baseUrl);
      const cookie = makeAuthCookie({ email: 'c@t.co', name: 'C', role: 'student' });
      await client.get('/api/x', { cookie });
      await client.get('/api/x', { cookie });
      assert.equal(calls, 2);
    } finally {
      await stopServer(server);
    }
  });
});

// ─── public /assets serving (before auth) ───────────────────────────────
describe('public /assets serving', () => {
  let server, baseUrl, calls, staticRoot;

  before(async () => {
    // 공유 ./web/dist를 쓰면 병렬로 도는 다른 테스트 파일의 픽스처와 teardown이 충돌하고
    // 리포 루트의 기존 내용도 지울 수 있다 — 스위트 전용 임시 디렉토리로 격리한다.
    staticRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fsk-assets-test-'));
    fs.mkdirSync(path.join(staticRoot, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(staticRoot, 'assets', 'fixture-abc123.js'), 'export const x = 1;\n');
    calls = 0;
    const app = createApp({
      express,
      staticRoot,
      validateUser: async () => { calls++; return { valid: true, role: null }; },
    }, () => 'admin'); // 모든 경로를 게이트 (entry처럼 정적 파일까지 admin)
    const started = await startServer(app);
    server = started.server;
    baseUrl = started.baseUrl;
  });

  after(async () => {
    if (server) await stopServer(server);
    fs.rmSync(staticRoot, { recursive: true, force: true });
  });

  it('serves content-hashed assets without auth and without hitting the validator', async () => {
    const cookie = makeAuthCookie({ email: 'u@t.co', name: 'U', role: 'admin' });
    const res = await fetch(`${baseUrl}/assets/fixture-abc123.js`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(calls, 0, 'asset request must not trigger revalidation');
  });

  it('missing asset falls through to the gate (redirect for non-API path)', async () => {
    const res = await fetch(`${baseUrl}/assets/nope.js`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');
  });

  it('non-asset paths are still gated', async () => {
    const res = await fetch(`${baseUrl}/index.html`, { redirect: 'manual' });
    assert.equal(res.status, 302);
  });
});

// ─── createSecretChecker ────────────────────────────────────────────────

describe('createSecretChecker', () => {
  it('matches only the exact secret', () => {
    const check = createSecretChecker('s3cret');
    assert.equal(check('s3cret'), true);
    assert.equal(check('s3creT'), false);
    assert.equal(check('s3cret '), false);
  });

  it('returns false for empty/non-string values and unset secret', () => {
    const check = createSecretChecker('s3cret');
    assert.equal(check(''), false);
    assert.equal(check(undefined), false);
    assert.equal(check(['s3cret']), false);
    const noSecret = createSecretChecker(undefined);
    assert.equal(noSecret('anything'), false);
  });
});

// ─── CSRF (Sec-Fetch-Site) 심층방어 ─────────────────────────────────────
describe('createApp CSRF middleware', () => {
  let server, baseUrl;
  let securityNow = 1_000;
  const securityWarnings = [];

  before(async () => {
    const app = createApp({
      express,
      validateUser: async () => ({ valid: true, role: 'admin' }),
      securityWarnNow: () => securityNow,
      logger: {
        warn: (req, action, detail, target) => securityWarnings.push({ action, detail, target }),
      },
    }, () => null);
    app.post('/api/write', (req, res) => res.json({ ok: true }));
    app.get('/api/read', (req, res) => res.json({ ok: true }));
    const started = await startServer(app);
    server = started.server;
    baseUrl = started.baseUrl;
  });

  after(async () => {
    if (server) await stopServer(server);
  });

  it('blocks cross-site writes and throttles their structured warnings', async () => {
    const blockedWrite = () => fetch(`${baseUrl}/api/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: '{}',
    });
    assert.equal((await blockedWrite()).status, 403);
    assert.equal((await blockedWrite()).status, 403);
    assert.equal(securityWarnings.length, 1, 'repeated attack traffic must not create one log per request');
    securityNow += 60_000;
    assert.equal((await blockedWrite()).status, 403);
    assert.deepEqual(securityWarnings, [
      {
        action: 'auth.csrf_rejected',
        detail: { reason: 'cross_site_write', method: 'POST', path: '/api/write' },
        target: '/api/write',
      },
      {
        action: 'auth.csrf_rejected',
        detail: { reason: 'cross_site_write', method: 'POST', path: '/api/write', suppressed: 1 },
        target: '/api/write',
      },
    ]);
  });

  it('allows same-origin and header-less write requests', async () => {
    for (const headers of [
      { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'none' },
      { 'Content-Type': 'application/json' }, // 내부 서비스·구형 클라이언트
    ]) {
      const res = await fetch(`${baseUrl}/api/write`, { method: 'POST', headers, body: '{}' });
      assert.equal(res.status, 200);
    }
  });

  it('never blocks reads (GET) regardless of Sec-Fetch-Site', async () => {
    const res = await fetch(`${baseUrl}/api/read`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(res.status, 200);
  });
});

// ─── Remote user revalidation (default-on) ────────────────────────────────
// 이 블록은 "AUTH_SERVER env가 있을 때만 재검증"이던 구멍의 회귀 방지용이다. 그때는
// URL을 빠뜨리면 validateUser가 null이 되어 JWT가 무검증으로 신뢰됐고, 삭제·강등된
// 사용자가 세션 만료(최대 7일)까지 권한을 유지했다. 이제 URL은 레지스트리 상수에서
// 오므로 env 없이도 재검증이 돌아야 하고, 끄는 방법은 검증기 주입뿐이다.
describe('remote user revalidation', () => {
  const cookie = makeAuthCookie({ email: 'u@test.com', name: 'U', role: 'admin' });

  async function withApp(deps, fn) {
    const app = createApp({ express, ...deps }, () => 'admin');
    app.get('/api/admin', (req, res) => res.json({ user: req.user.email, role: req.user.role }));
    const started = await startServer(app);
    try {
      await fn(createClient(started.baseUrl));
    } finally {
      await stopServer(started.server);
    }
  }

  const priorAuthServer = process.env.AUTH_SERVER;
  after(() => {
    // 이 블록이 파일 끝이 아니게 될 때를 대비해 되돌린다.
    if (priorAuthServer === undefined) delete process.env.AUTH_SERVER;
    else process.env.AUTH_SERVER = priorAuthServer;
  });

  it('revalidates without AUTH_SERVER set, using the registry default', async () => {
    delete process.env.AUTH_SERVER;
    await withApp({}, async (client) => {
      // 레지스트리 기본값(http://auth:9100)은 테스트 머신에서 닿지 않는다 → transient →
      // fail-close. 요청이 거부된다는 것이 곧 재검증이 시도됐다는 증거다. 구현이
      // 회귀해 validateUser가 null이 되면 JWT가 그대로 신뢰돼 200이 나온다.
      const res = await client.get('/api/admin', { cookie });
      assert.equal(res.status, 401, 'an unreachable auth service must not be treated as "user is valid"');
      // transient 장애에서는 쿠키를 보존해 복구 후 재-OAuth 없이 세션이 이어져야 한다.
      assert.equal(res.headers.get('set-cookie'), null, 'a transient failure must not clear the session');
    });
  });

  it('an injected validator is the only way to skip the HTTP round-trip', async () => {
    delete process.env.AUTH_SERVER;
    await withApp({ validateUser: TRUST_JWT }, async (client) => {
      const res = await client.get('/api/admin', { cookie });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).user, 'u@test.com');
    });
  });

  it('an injected validator still propagates deletion and demotion', async () => {
    delete process.env.AUTH_SERVER;
    await withApp({ validateUser: async () => ({ valid: false, role: null }) }, async (client) => {
      const res = await client.get('/api/admin', { cookie });
      assert.equal(res.status, 401, 'deleted user is rejected');
      // 확정 무효는 transient와 달리 쿠키를 지운다.
      assert.match(res.headers.get('set-cookie') || '', /fsk_session=;/, 'a confirmed deletion clears the session');
    });
    await withApp({ validateUser: async () => ({ valid: true, role: 'student' }) }, async (client) => {
      // 강등은 라우트 접근을 막고(admin 전용), 주입이 재검증을 우회하지 못함을 보인다.
      assert.equal((await client.get('/api/admin', { cookie })).status, 403, 'demoted user loses admin');
    });
  });

  // 주입된 DB 검증기의 예외와 원격 Auth의 네트워크 오류는 일시적인 검증 실패로 처리한다.
  it('treats a throwing validator as a transient failure, not a 500', async () => {
    delete process.env.AUTH_SERVER;
    // 내장 경로와 같은 조건에서 로그를 남기는지도 함께 고정한다. 조용히 fail-close 하면
    // auth의 DB 오류가 전 요청 401로 나타나면서 아무 진단도 남지 않는다.
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      await withApp({ validateUser: async () => { throw new Error('db is down'); } }, async (client) => {
        const res = await client.get('/api/admin', { cookie });
        assert.equal(res.status, 401, 'a throwing validator must fail closed, not 500');
        assert.equal(res.headers.get('set-cookie'), null, 'a transient failure must not clear the session');
      });
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(
      warnings.some((w) => w.includes('fail-close') && w.includes('u@test.com') && w.includes('db is down')),
      `a thrown validator error must be logged, got: ${JSON.stringify(warnings)}`,
    );
  });
});

// ─── Required-secret boot guards ──────────────────────────────────────────
// INTERNAL_SECRET을 재검증 조건에서 빼면서 이 가드가 그 시크릿의 유일한 방어선이 됐다.
// 프로덕션 exit 분기를 통째로 지워도 전 스위트가 통과하므로, 자식 프로세스로 직접 고정한다.
describe('INTERNAL_SECRET boot guard', () => {
  // 부모 env를 상속한다(PATH·HOME 없이는 자식 node가 뜨지 않는다). 검사 대상 변수만 조작.
  async function boot({ nodeEnv, internalSecret }) {
    const { spawnSync } = await import('node:child_process');
    // `-e` 스크립트는 파일 URL 기준이 없어 상대 동적 import가 cwd로 해석된다. 절대 URL을
    // 넘기지 않으면 MODULE_NOT_FOUND도 exit 1이라 가드를 안 타고도 통과해 버린다.
    const setupUrl = new URL('../../shared/server/express-setup.mjs', import.meta.url).href;
    const script = `
      import { createRequire } from 'node:module';
      const require = createRequire('${import.meta.url}');
      const express = require('../../auth/node_modules/express');
      const { createApp } = await import('${setupUrl}');
      createApp({ express }, () => null);
      console.log('BOOTED');
    `;
    const env = { ...process.env, NODE_ENV: nodeEnv, JWT_SECRET: TEST_SECRET };
    if (internalSecret) env.INTERNAL_SECRET = internalSecret;
    else delete env.INTERNAL_SECRET;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  }

  it('aborts a production boot when INTERNAL_SECRET is missing', async () => {
    const { code, stdout, stderr } = await boot({ nodeEnv: 'production' });
    assert.equal(code, 1, 'production must not boot without INTERNAL_SECRET');
    assert.doesNotMatch(stdout, /BOOTED/);
    assert.match(stderr, /INTERNAL_SECRET must be set in production/);
  });

  it('boots with a warning outside production', async () => {
    const { code, stdout, stderr } = await boot({ nodeEnv: 'development' });
    assert.equal(code, 0, 'non-production still boots');
    assert.match(stdout, /BOOTED/);
    assert.match(stderr, /INTERNAL_SECRET is not set/);
  });

  it('boots silently when the secret is present', async () => {
    const { code, stderr } = await boot({ nodeEnv: 'production', internalSecret: TEST_INTERNAL_SECRET });
    assert.equal(code, 0);
    assert.doesNotMatch(stderr, /INTERNAL_SECRET/);
  });
});
