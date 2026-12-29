import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { readYaml } from '../helpers/workflows.mjs';

const require = createRequire(import.meta.url);
const express = require('../../auth/node_modules/express');
const Database = require('../../auth/node_modules/better-sqlite3');

import {
  tmpDbPath,
  makeAuthCookie,
  createClient,
  startServer,
  stopServer,
  cleanup,
  setupTestEnv,
  testSite,
  TRUST_JWT,
} from '../helpers/test-utils.mjs';

setupTestEnv();

import { createServiceSkeleton, addSpaFallback, runIfDirect } from '../../shared/server/service-bootstrap.mjs';
import { servicePort, RUNTIME_SERVICE_NAMES } from '../../shared/server/services.mjs';

describe('createServiceSkeleton', () => {
  const dbPath = tmpDbPath();
  after(() => cleanup(dbPath));

  it('wires db, logger, /api/health, /api/logs and dbRun', async () => {
    const { app, db, logger, dbRun } = createServiceSkeleton({
      name: 'skeltest', express, Database,
      options: { dbPath, validateUser: TRUST_JWT },
      authRoleFn: (req) => (req.path === '/api/health' ? null : 'admin'),
    });
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='logs'").get(), 'logs table created');
    logger.log(null, 'skel.test', null);
    assert.equal(dbRun(() => 42).result, 42);

    const { server, baseUrl } = await startServer(app);
    try {
      const client = createClient(baseUrl);
      const health = await client.get('/api/health');
      assert.equal(await health.text(), 'ok');

      const blocked = await fetch(`${baseUrl}/api/write`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
        body: '{}',
      });
      assert.equal(blocked.status, 403);
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM logs WHERE action = 'auth.csrf_rejected'").get().count,
        1,
        'the skeleton must inject its structured logger into shared security middleware',
      );

      const adminCookie = makeAuthCookie({ email: 'a@t.co', name: 'A', role: 'admin' });
      const logsRes = await client.get('/api/logs', { cookie: adminCookie });
      assert.equal(logsRes.status, 200);
      const data = await logsRes.json();
      assert.equal(data.service, 'skeltest');
      assert.ok(data.logs.some((l) => l.action === 'skel.test'));

      const denied = await client.get('/api/logs', {
        cookie: makeAuthCookie({ email: 's@t.co', name: 'S', role: 'student' }),
      });
      assert.equal(denied.status, 403, '/api/logs stays admin-gated');
    } finally {
      await stopServer(server);
    }
    db.close();
  });

  it('defaults the db file to ./data/<name>.db and honors dbFile override', () => {
    fs.mkdirSync('./data', { recursive: true });
    const a = createServiceSkeleton({
      name: 'skelfile', express, Database, options: { validateUser: TRUST_JWT },
    });
    a.db.close();
    assert.ok(fs.existsSync('./data/skelfile.db'));

    const b = createServiceSkeleton({
      name: 'skelfile', express, Database, options: { validateUser: TRUST_JWT }, dbFile: 'other.db',
    });
    b.db.close();
    assert.ok(fs.existsSync('./data/other.db'));
    cleanup('./data/skelfile.db', './data/other.db');
  });
});

describe('addSpaFallback', () => {
  it('registers a catch-all that serves index.html', async () => {
    // 공유 ./web/dist 대신 스위트 전용 임시 루트 — 병렬 파일의 픽스처/teardown과 충돌 방지.
    // sendFile은 절대 경로 root를 요구하므로 mkdtemp 결과를 그대로 쓴다.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fsk-spa-test-'));
    fs.writeFileSync(path.join(root, 'index.html'), '<html>spa</html>');
    try {
      const app = express();
      // Skeleton apps carry the deployment's site configuration for SPA HTML.
      app.locals.site = testSite();
      addSpaFallback(app, root);
      const { server, baseUrl } = await startServer(app);
      try {
        const res = await fetch(`${baseUrl}/some/deep/route`);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), '<html>spa</html>');
      } finally {
        await stopServer(server);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('runIfDirect', () => {
  it('no-ops when the module is not the entrypoint', () => {
    let called = false;
    runIfDirect({ filename: '/definitely/not/argv1.mjs' }, 'auth', () => {
      called = true;
      return { app: null, db: null };
    });
    assert.equal(called, false);
  });
});

describe('servicePort', () => {
  it('matches the ports declared in compose.yml (registry drift guard)', () => {
    const { services } = readYaml('compose.yml');
    for (const name of RUNTIME_SERVICE_NAMES) {
      const port = servicePort(name);
      const service = services[name];
      if (name !== 'competition') assert.equal(Number(service.build.args.PORT), port, name);
      const endpoint = name === 'competition' ? '/health/ready' : '/api/health';
      assert.ok(service.healthcheck.test.join(' ').includes(':' + port + endpoint), name);
    }
  });

  it('throws on unknown service names', () => {
    assert.throws(() => servicePort('nope'));
  });
});
