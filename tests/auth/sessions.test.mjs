import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  useTestApp,
  startTestApp,
  testSite,
  TEST_SECRET,
  TEST_INTERNAL_SECRET,
} from '../helpers/test-utils.mjs';
import { createAuthApp } from '../../auth/index.mjs';
import { startAuth, adminCookie, officialCookie, studentCookie } from './fixture.mjs';

let fixture, baseUrl, client, db;

before(async () => {
  fixture = await startAuth();
  ({ baseUrl, client, db } = fixture);
});

after(() => fixture?.close());

describe('OAuth endpoints', () => {
  it('GET /api/login redirects to Google (302)', async () => {
    const rawRes = await fetch(`${baseUrl}/api/login`, { redirect: 'manual' });
    assert.equal(rawRes.status, 302);
    const location = rawRes.headers.get('location');
    assert.ok(location.includes('accounts.google.com'), 'should redirect to Google');
    assert.ok(location.includes('client_id=test-client-id'), 'should include client_id');
  });

  it('GET /api/login sends the callback on the configured public origin', async (t) => {
    const started = await startTestApp(createAuthApp, {
      site: testSite({ PUBLIC_URL: 'https://competition.test/' }),
    });
    t.after(started.close);
    const rawRes = await fetch(`${started.baseUrl}/api/login`, { redirect: 'manual' });
    const location = new URL(rawRes.headers.get('location'));
    assert.equal(location.searchParams.get('redirect_uri'), 'https://competition.test/auth/api/callback');
  });

  it('GET /api/login sets nonce cookie', async () => {
    const rawRes = await fetch(`${baseUrl}/api/login`, { redirect: 'manual' });
    const setCookie = rawRes.headers.get('set-cookie');
    assert.ok(setCookie, 'should set cookie');
    assert.ok(setCookie.includes('fsk_oauth_nonce='), 'should set nonce cookie');
  });

  it('GET /api/login preserves redirect parameter in state', async () => {
    const rawRes = await fetch(`${baseUrl}/api/login?redirect=/entry`, { redirect: 'manual' });
    const location = rawRes.headers.get('location');
    // State is URL-encoded JSON containing the redirect
    assert.ok(location.includes('state='), 'should include state param');
    const url = new URL(location);
    const state = JSON.parse(url.searchParams.get('state'));
    assert.equal(state.redirect, '/entry');
  });

  it('GET /api/login sanitizes absolute URL redirect', async () => {
    const rawRes = await fetch(`${baseUrl}/api/login?redirect=https://evil.com`, { redirect: 'manual' });
    const location = rawRes.headers.get('location');
    const url = new URL(location);
    const state = JSON.parse(url.searchParams.get('state'));
    assert.equal(state.redirect, '/', 'absolute URLs should be sanitized to /');
  });

  it('GET /api/login sanitizes protocol-relative redirect', async () => {
    const rawRes = await fetch(`${baseUrl}/api/login?redirect=//evil.com`, { redirect: 'manual' });
    const location = rawRes.headers.get('location');
    const url = new URL(location);
    const state = JSON.parse(url.searchParams.get('state'));
    assert.equal(state.redirect, '/', 'protocol-relative URLs should be sanitized to /');
  });

  it('GET /api/login sanitizes backslash protocol-relative redirect', async () => {
    // Browsers normalize a backslash after the leading slash into a slash, so
    // "/\evil.com" resolves to "//evil.com" → https://evil.com (open redirect).
    const rawRes = await fetch(`${baseUrl}/api/login?redirect=${encodeURIComponent('/\\evil.com')}`, { redirect: 'manual' });
    const url = new URL(rawRes.headers.get('location'));
    const state = JSON.parse(url.searchParams.get('state'));
    assert.equal(state.redirect, '/', 'backslash protocol-relative URLs should be sanitized to /');
  });

  it('GET /api/login sanitizes redirect with control characters', async () => {
    const rawRes = await fetch(`${baseUrl}/api/login?redirect=${encodeURIComponent('/\tevil')}`, { redirect: 'manual' });
    const url = new URL(rawRes.headers.get('location'));
    const state = JSON.parse(url.searchParams.get('state'));
    assert.equal(state.redirect, '/', 'control characters should be sanitized to /');
  });

  it('GET /api/login preserves a legitimate absolute path redirect', async () => {
    const rawRes = await fetch(`${baseUrl}/api/login?redirect=${encodeURIComponent('/documents')}`, { redirect: 'manual' });
    const url = new URL(rawRes.headers.get('location'));
    const state = JSON.parse(url.searchParams.get('state'));
    assert.equal(state.redirect, '/documents', 'same-origin path should be preserved');
  });

  it('GET /api/callback redirects to landing on CSRF failure (no nonce cookie)', async () => {
    const state = JSON.stringify({ redirect: '/', nonce: 'fake-nonce' });
    const rawRes = await fetch(`${baseUrl}/api/callback?code=testcode&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
    });
    assert.equal(rawRes.status, 302);
    const location = rawRes.headers.get('location');
    assert.equal(location, '/?login_error=nonce', 'should redirect with nonce error');
  });

  it('GET /api/callback handles missing code with valid nonce', async () => {
    // First get a nonce from /api/login
    const loginRes = await fetch(`${baseUrl}/api/login`, { redirect: 'manual' });
    const setCookie = loginRes.headers.get('set-cookie');
    const nonceCookie = setCookie.split(';')[0]; // fsk_oauth_nonce=xxx

    const location = loginRes.headers.get('location');
    const url = new URL(location);
    const state = url.searchParams.get('state');

    // Call callback without code but with matching nonce
    const callbackRes = await fetch(`${baseUrl}/api/callback?state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
      headers: { Cookie: nonceCookie },
    });
    assert.equal(callbackRes.status, 302);
    const callbackLocation = callbackRes.headers.get('location');
    assert.equal(callbackLocation, '/?login_error=cancelled', 'should redirect with cancelled error');
  });
});

describe('POST /api/logout', () => {
  it('clears cookies on logout', async () => {
    const res = await fetch(`${baseUrl}/api/logout`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      redirect: 'manual',
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get('set-cookie');
    assert.ok(setCookie, 'should set cookies');
    assert.ok(setCookie.includes('fsk_session=;'), 'should clear session cookie');
    assert.ok(setCookie.includes('fsk_user=;'), 'should clear user cookie');
    assert.ok(setCookie.includes('Max-Age=0'), 'should expire cookies');
  });

  it('clears every principal cookie even without a valid session', async () => {
    const res = await client.post('/api/logout');
    assert.equal(res.status, 200);
    const setCookie = res.headers.get('set-cookie');
    assert.ok(setCookie.includes('fsk_session=;'));
    assert.ok(setCookie.includes('fsk_device=;'));
  });

  it('lets a browser holding both a human and a device cookie escape the ambiguous state', async () => {
    const res = await fetch(`${baseUrl}/api/logout`, {
      method: 'POST',
      headers: { Cookie: `${adminCookie}; fsk_device=stale-device-token` },
      redirect: 'manual',
    });
    assert.equal(res.status, 200);
    const cookies = res.headers.getSetCookie();
    for (const name of ['fsk_session', 'fsk_user', 'fsk_device']) {
      assert.ok(cookies.some((c) => c.startsWith(`${name}=;`) && c.includes('Max-Age=0')), `${name} cleared`);
    }
  });
});

describe('Rate limiting', () => {
  const fixture = useTestApp(startAuth);
  it('redirects with login_error=rate_limit after 20 requests to /api/login', async () => {
    // Send 21 requests rapidly from the same IP
    const results = [];
    for (let i = 0; i < 21; i++) {
      const res = await fetch(`${fixture.baseUrl}/api/login`, { redirect: 'manual' });
      results.push({ status: res.status, location: res.headers.get('location') });
    }

    // The 21st request (index 20) should be rate limited with a redirect
    const rateLimited = results.find(r => r.status === 302 && r.location?.includes('login_error=rate_limit'));
    assert.ok(rateLimited, 'should redirect with rate_limit error after exceeding rate limit');
  });

  // 무차별 대입 중 위반마다 warn을 남기면 초당 수십 행으로 로그 뷰어가 침수된다.
  // 윈도우당 첫 위반(count===21)만 기록해야 한다. 전용 IP로 다른 테스트와 격리.
  it('logs auth.rate_limit only once per window despite repeated violations', async () => {
    const ip = '198.51.100.42';
    for (let i = 0; i < 26; i++) {
      await fetch(`${fixture.baseUrl}/api/login`, { redirect: 'manual', headers: { 'X-Real-IP': ip } });
    }

    const rows = fixture.db.prepare(
      "SELECT level, detail FROM logs WHERE action = 'auth.rate_limit' AND detail LIKE ?",
    ).all(`%${ip}%`);
    assert.equal(rows.length, 1, 'exactly one warn for the whole window, not one per violation');
    assert.equal(rows[0].level, 'warn');
    assert.equal(JSON.parse(rows[0].detail).count, 21, 'the logged violation is the first one');
  });
});

describe('GET /api/session', () => {
  it('returns name and role for valid admin session', async () => {
    const res = await client.get('/api/session', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.name, 'Admin');
    assert.equal(data.role, 'admin');
  });

  it('returns correct role for student session', async () => {
    db.prepare("INSERT OR IGNORE INTO users (email, name, role, active) VALUES ('student@test.com', 'Student', 'student', 1)").run();
    const res = await client.get('/api/session', { cookie: studentCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.name, 'Student');
    assert.equal(data.role, 'student');
  });

  it('returns 401 without cookie', async () => {
    const res = await client.get('/api/session');
    assert.equal(res.status, 401);
  });

  it('returns 401 with invalid JWT', async () => {
    const res = await client.get('/api/session', { cookie: 'fsk_session=invalid.jwt.token' });
    assert.equal(res.status, 401);
  });
});

describe('GET /api/forward-auth', () => {
  it('returns 403 without X-Forward-Auth-Key header', async () => {
    const res = await client.get('/api/forward-auth', { cookie: adminCookie });
    assert.equal(res.status, 403);
  });

  it('returns 403 with wrong key', async () => {
    const res = await client.get('/api/forward-auth', {
      cookie: adminCookie,
      headers: { 'X-Forward-Auth-Key': 'wrong-secret' },
    });
    assert.equal(res.status, 403);
  });

  it('returns 403 for an empty forward-auth key', async () => {
    const res = await client.get('/api/forward-auth', {
      cookie: adminCookie,
      headers: { 'X-Forward-Auth-Key': '' },
    });
    assert.equal(res.status, 403);
  });

  it('returns 401 without user session', async () => {
    const res = await client.get('/api/forward-auth?permission=files.access', {
      headers: { 'X-Forward-Auth-Key': TEST_INTERNAL_SECRET },
    });
    assert.equal(res.status, 401);
  });

  it('rejects a missing or unknown permission', async () => {
    const missing = await client.get('/api/forward-auth', {
      cookie: adminCookie,
      headers: { 'X-Forward-Auth-Key': TEST_INTERNAL_SECRET },
    });
    assert.equal(missing.status, 400);

    const unknown = await client.get('/api/forward-auth?permission=unknown.service', {
      cookie: adminCookie,
      headers: { 'X-Forward-Auth-Key': TEST_INTERNAL_SECRET },
    });
    assert.equal(unknown.status, 400);
  });

  it('returns 403 when an official lacks the requested permission', async () => {
    db.prepare("INSERT OR IGNORE INTO users (email, name, role, active) VALUES ('official@test.com', 'Official', 'official', 1)").run();
    db.prepare("DELETE FROM user_permission WHERE user_id = (SELECT id FROM users WHERE email = 'official@test.com')").run();
    const res = await client.get('/api/forward-auth?permission=files.access', {
      cookie: officialCookie,
      headers: { 'X-Forward-Auth-Key': TEST_INTERNAL_SECRET },
    });
    assert.equal(res.status, 403);
  });

  it('authorizes an official through an explicit permission grant', async () => {
    const user = db.prepare("SELECT id FROM users WHERE email = 'official@test.com'").get();
    db.prepare("INSERT OR IGNORE INTO user_permission (user_id, permission_key) VALUES (?, 'files.access')").run(user.id);
    const res = await client.get('/api/forward-auth?permission=files.access', {
      cookie: officialCookie,
      headers: { 'X-Forward-Auth-Key': TEST_INTERNAL_SECRET },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-forwarded-user'), 'official@test.com');
  });

  it('expands management grants but keeps Queue and Inspection independent', async () => {
    const user = db.prepare("SELECT id FROM users WHERE email = 'official@test.com'").get();
    db.prepare("DELETE FROM user_permission WHERE user_id = ?").run(user.id);
    db.prepare("INSERT INTO user_permission (user_id, permission_key) VALUES (?, 'queue.manage')").run(user.id);
    const queue = await client.get('/api/forward-auth?permission=queue.operate', {
      cookie: officialCookie,
      headers: { 'X-Forward-Auth-Key': TEST_INTERNAL_SECRET },
    });
    assert.equal(queue.status, 200);

    const inspection = await client.get('/api/forward-auth?permission=inspection.operate', {
      cookie: officialCookie,
      headers: { 'X-Forward-Auth-Key': TEST_INTERNAL_SECRET },
    });
    assert.equal(inspection.status, 403);
  });

  it('lets an admin satisfy any known human permission', async () => {
    const res = await client.get('/api/forward-auth?permission=inspection.manage', {
      cookie: adminCookie,
      headers: { 'X-Forward-Auth-Key': TEST_INTERNAL_SECRET },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-forwarded-user'), 'admin@test.com');
  });
});

describe('Auth middleware integration', () => {
  it('X-Internal-Service header is restricted to internal endpoints', async () => {
    const internal = await client.get('/api/users/access/admin@test.com', {
      headers: { 'X-Internal-Service': TEST_INTERNAL_SECRET },
    });
    assert.equal(internal.status, 200);

    const users = await client.get('/api/internal/users', {
      headers: { 'X-Internal-Service': TEST_INTERNAL_SECRET },
    });
    assert.equal(users.status, 200);
    const internalUsers = await users.json();
    assert.ok(internalUsers.some((user) => user.email === 'admin@test.com'));
    assert.equal('permissions' in internalUsers[0], false);
    assert.equal('protected' in internalUsers[0], false);

    const admin = await client.get('/api/users', {
      headers: { 'X-Internal-Service': TEST_INTERNAL_SECRET },
    });
    assert.equal(admin.status, 403);
  });

  it('wrong X-Internal-Service header is explicitly rejected', async () => {
    const res = await client.get('/api/users', {
      headers: { 'X-Internal-Service': 'wrong-secret' },
    });
    assert.equal(res.status, 403);
  });

  it('expired JWT returns 401 on protected endpoints', async () => {
    const { createJWT } = await import('../../shared/server/express-setup.mjs');
    const expired = createJWT({ email: 'admin@test.com', name: 'Admin', role: 'admin' }, TEST_SECRET, -1);
    const res = await client.get('/api/users', { cookie: `fsk_session=${expired}` });
    assert.equal(res.status, 401);
  });

  it('invalid JWT token returns 401', async () => {
    const res = await client.get('/api/users', { cookie: 'fsk_session=invalid.token.here' });
    assert.equal(res.status, 401);
  });

  it('unknown API paths default to admin-only (fail-close)', async () => {
    const res = await client.get('/api/nonexistent');
    assert.equal(res.status, 401);
  });
});

describe('OAuth callback applicant branch', () => {
  // Drives the real /api/login → /api/callback flow with Google token/userinfo mocked.
  async function runCallback(email, name, redirect = undefined, picture = undefined) {
    // Unique source IP so the per-IP OAuth rate limiter (20/min) doesn't trip
    // late in the suite after the many earlier login/callback calls.
    const xff = { 'X-Forwarded-For': '203.0.113.50' };
    const loginUrl = new URL(`${baseUrl}/api/login`);
    if (redirect) loginUrl.searchParams.set('redirect', redirect);
    const loginRes = await fetch(loginUrl, { redirect: 'manual', headers: xff });
    const nonceCookie = loginRes.headers.get('set-cookie').split(';')[0];
    const state = new URL(loginRes.headers.get('location')).searchParams.get('state');

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/oauth2/v2/userinfo')) {
        return new Response(JSON.stringify({ email, name, picture }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(url, opts);
    };
    try {
      return await origFetch(`${baseUrl}/api/callback?code=testcode&state=${encodeURIComponent(state)}`, {
        redirect: 'manual',
        headers: { Cookie: nonceCookie, ...xff },
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  it('registered login carries the Google profile picture into the session and readable cookie', async () => {
    db.prepare("INSERT OR IGNORE INTO users (email, name, role, active) VALUES ('cb-picture@example.com', 'CB Picture', 'official', 1)").run();
    const picture = 'https://lh3.googleusercontent.com/a/ACg8ocK-example=s96-c';
    const res = await runCallback('cb-picture@example.com', 'CB Picture', undefined, picture);
    assert.equal(res.status, 302);
    const cookies = res.headers.getSetCookie();
    const readable = cookies.find((c) => c.startsWith('fsk_user='));
    assert.deepEqual(JSON.parse(decodeURIComponent(readable.slice('fsk_user='.length).split(';')[0])), {
      name: 'CB Picture', picture, role: 'official', permissions: [], accessRevision: 0,
    });
    const sessionCookie = cookies.find((c) => c.startsWith('fsk_session=')).split(';')[0];
    const session = await client.get('/api/session', { cookie: sessionCookie });
    assert.equal(session.status, 200);
    assert.equal((await session.json()).picture, picture);

    // Only Google's image CDN is accepted; anything else degrades to the emoji fallback.
    const spoofed = await runCallback('cb-picture@example.com', 'CB Picture', undefined, 'https://evil.example/avatar.png');
    const spoofedReadable = spoofed.headers.getSetCookie().find((c) => c.startsWith('fsk_user='));
    assert.equal(JSON.parse(decodeURIComponent(spoofedReadable.slice('fsk_user='.length).split(';')[0])).picture, '');
  });

  it('unregistered login while OPEN issues an applicant cookie and redirects to /auth/apply', async () => {
    await client.patch('/api/applications/config', { body: { open: true }, cookie: adminCookie });
    const res = await runCallback('cb-applicant@example.com', 'CB Applicant', '/auth/apply');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/auth/apply');
    const cookies = res.headers.getSetCookie();
    assert.ok(cookies.some((c) => /^fsk_applicant=[\w-]+\.[\w-]+\.[\w-]+/.test(c)), 'applicant cookie issued');
    assert.ok(!cookies.some((c) => /^fsk_session=[^;]/.test(c)), 'no full session issued');
    assert.equal(db.prepare("SELECT 1 FROM users WHERE email = 'cb-applicant@example.com'").get(), undefined);
  });

  it('unregistered sidebar login while OPEN is rejected and does not issue an applicant cookie', async () => {
    await client.patch('/api/applications/config', { body: { open: true }, cookie: adminCookie });
    const res = await runCallback('cb-sidebar@example.com', 'CB Sidebar', '/');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/?login_error=unregistered');
    const cookies = res.headers.getSetCookie();
    assert.ok(!cookies.some((c) => /^fsk_applicant=[^;]/.test(c)), 'no applicant cookie from non-apply login');
    assert.equal(db.prepare("SELECT 1 FROM users WHERE email = 'cb-sidebar@example.com'").get(), undefined);
  });

  it('unregistered login while CLOSED is rejected as before', async () => {
    await client.patch('/api/applications/config', { body: { open: false }, cookie: adminCookie });
    const res = await runCallback('cb-rejected@example.com', 'CB Rejected');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/?login_error=unregistered');
    const cookies = res.headers.getSetCookie();
    assert.ok(!cookies.some((c) => /^fsk_applicant=[^;]/.test(c)), 'no applicant cookie when closed');
  });
});

describe('OAuth callback TEST_SERVER flag', () => {
  // Same mocked login→callback flow, but with a distinct source IP so the
  // per-IP OAuth rate limiter doesn't collide with the applicant-branch suite.
  async function runCallback(email, name, redirect = undefined) {
    const xff = { 'X-Forwarded-For': '203.0.113.77' };
    const loginUrl = new URL(`${baseUrl}/api/login`);
    if (redirect) loginUrl.searchParams.set('redirect', redirect);
    const loginRes = await fetch(loginUrl, { redirect: 'manual', headers: xff });
    const nonceCookie = loginRes.headers.get('set-cookie').split(';')[0];
    const state = new URL(loginRes.headers.get('location')).searchParams.get('state');

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/oauth2/v2/userinfo')) {
        return new Response(JSON.stringify({ email, name }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(url, opts);
    };
    try {
      return await origFetch(`${baseUrl}/api/callback?code=testcode&state=${encodeURIComponent(state)}`, {
        redirect: 'manual',
        headers: { Cookie: nonceCookie, ...xff },
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  let savedTestServer;
  before(() => { savedTestServer = process.env.TEST_SERVER; });
  after(() => {
    if (savedTestServer === undefined) delete process.env.TEST_SERVER;
    else process.env.TEST_SERVER = savedTestServer;
  });

  it('TEST_SERVER="false" does NOT auto-register an unregistered user (the string-truthy footgun)', async () => {
    process.env.TEST_SERVER = 'false';
    await client.patch('/api/applications/config', { body: { open: false }, cookie: adminCookie });
    const email = 'ts-false@example.com';
    const res = await runCallback(email, 'TS False', '/');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/?login_error=unregistered', 'must be rejected, not auto-registered');
    assert.equal(db.prepare('SELECT 1 FROM users WHERE email = ?').get(email), undefined, 'no user row created');
    const cookies = res.headers.getSetCookie();
    assert.ok(!cookies.some((c) => /^fsk_session=[^;]/.test(c)), 'no session issued');
  });

  it('TEST_SERVER="true" auto-registers an unregistered user as admin', async () => {
    process.env.TEST_SERVER = 'true';
    const email = 'ts-true@example.com';
    const res = await runCallback(email, 'TS True', '/');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/', 'logged in and redirected');
    const row = db.prepare('SELECT role, active FROM users WHERE email = ?').get(email);
    assert.ok(row, 'user row created');
    assert.equal(row.role, 'admin');
    assert.equal(row.active, 1);
  });
});
