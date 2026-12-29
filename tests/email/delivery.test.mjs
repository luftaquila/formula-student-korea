import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createDocumentsApp } from "../../competition/modules/documents/index.mjs";
import { currentCompetitionYear } from "../../shared/common/competition-year.mjs";
import { assertSupportDatabaseSchema } from "../../competition/lib/support-database-validation.mjs";
import { createQuota } from "../../email/server/services/quota.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createEmailApp } from "../../email/index.mjs";
import {
  cleanup, createClient, makeAuthCookie, setupTestEnv, startServer, stopServer,
  tmpDbPath, TRUST_JWT, TEST_INTERNAL_SECRET,
} from "../helpers/test-utils.mjs";

setupTestEnv();
const cookie = makeAuthCookie({ email: "admin@test.invalid", role: "admin", name: "Admin" });
const message = { subject: "test", htmlContent: "<p>Test</p>", recipients: ["one@test.invalid"] };
const credits = amount => Response.json({ plan: [{ type: "free", creditsType: "sendLimit", credits: amount }] });
const accepted = () => Response.json({ messageId: "accepted" }, { status: 201 });

async function service(t, { account = () => credits(10), send = accepted, ...options } = {}) {
  const dbPath = options.dbPath || tmpDbPath();
  if (!options.dbPath) t.after(() => cleanup(dbPath));
  const lookups = [];
  const sends = [];
  const created = createEmailApp({
    dbPath, validateUser: TRUST_JWT, ...options,
    fetchFn(url, init) {
      if (url.endsWith("/account")) {
        lookups.push(init);
        return account(init);
      }
      assert.ok(url.endsWith("/smtp/email"));
      sends.push(init);
      return send(init);
    },
  });
  function configure(config) {
    for (const [key, value] of Object.entries(config)) {
      created.db.prepare("UPDATE config SET value=? WHERE key=?").run(value, key);
    }
  }
  configure({ brevo_api_key: "key-a", brevo_sender_email: "test@test.invalid" });
  const { server, baseUrl } = await startServer(created.app);
  t.after(async () => { await stopServer(server); created.db.close(); });
  const client = createClient(baseUrl);
  return {
    client, configure, lookups, sends, baseUrl, db: created.db,
    post: (data = {}) => client.post("/api/send", { cookie, body: { ...message, ...data } }),
    internal: (data = {}) => client.post("/api/internal/send", {
      headers: { "X-Internal-Service": TEST_INTERNAL_SECRET },
      body: { ...message, source: "documents", deliveryId: "2026:13:session_open:17", ...data },
    }),
  };
}

test("one available credit cannot be shared by two overlapping sends", async t => {
  const began = Promise.withResolvers();
  const release = Promise.withResolvers();
  let first = true;
  const svc = await service(t, {
    account: () => credits(1),
    send: async () => {
      if (first) {
        first = false;
        began.resolve();
        await release.promise;
      }
      return accepted();
    },
  });
  const inFlight = svc.post();
  await began.promise;
  const other = await svc.post();
  release.resolve();
  assert.equal((await inFlight).status, 200);
  assert.equal(other.status, 400);
  assert.equal(svc.lookups.length, 1);
  assert.equal(svc.sends.length, 1);
});

test("credit and delivery requests never follow redirects with the provider key", async t => {
  const svc = await service(t);
  assert.equal((await svc.post()).status, 200);
  assert.equal(svc.lookups[0].redirect, "error");
  assert.equal(svc.sends[0].redirect, "error");
});

test("unavailable, corrupt and unexpected plans never authorize a send", async t => {
  const responses = [
    new Response("unavailable", { status: 503 }), new Response("broken"),
    credits("3"), credits(-1), Response.json({ plan: [] }),
  ];
  const svc = await service(t, { account: () => responses.shift() });
  const statuses = [];
  for (let index = 0; index < 5; index++) {
    svc.configure({ brevo_api_key: "bad-" + index });
    statuses.push((await svc.post()).status);
  }
  assert.deepEqual(statuses, [503, 503, 503, 503, 503]);
  assert.equal(svc.sends.length, 0);
});

test("partial failures return only definite rejections for retry and refund their credits", async t => {
  const svc = await service(t, {
    account: () => credits(3),
    send: init => {
      const recipient = JSON.parse(init.body).to[0].email;
      if (recipient.startsWith("bad")) return Response.json({ message: "rejected" }, { status: 400 });
      if (recipient.startsWith("unknown")) return Response.json({}, { status: 201 });
      return accepted();
    },
  });
  const recipients = ["bad@test.invalid", "ok@test.invalid", "unknown@test.invalid"];
  const reply = await svc.post({ recipients });
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), {
    success: true, messageId: "accepted", successCount: 1, failedCount: 2,
    failedRecipients: [recipients[0]], uncertainRecipients: [recipients[2]],
  });
  assert.equal((await svc.post()).status, 200);
  assert.equal((await svc.post()).status, 400);
  assert.equal(svc.db.prepare("SELECT COUNT(*) AS n FROM email_log WHERE status = 'error'").get().n, 2);
});

test("replaying a scheduled delivery after a lost response or restart does not contact the provider twice", async t => {
  const dbPath = tmpDbPath();
  t.after(() => cleanup(dbPath));
  const first = await service(t, { dbPath });
  assert.equal((await first.internal()).status, 200);
  const second = await service(t, { dbPath });
  const replayed = await second.internal();
  assert.equal(replayed.status, 200);
  assert.equal((await replayed.json()).messageId, "accepted");
  assert.equal(second.sends.length, 0);
  assert.equal(second.db.prepare("SELECT COUNT(*) AS n FROM email_log").get().n, 1);
  assert.equal((await second.internal({ recipients: ["two@test.invalid"] })).status, 200);
  assert.equal(second.sends.length, 1);
});

test("scheduled sends can recover after refusal or an unknown result without duplicating an acknowledged send", async t => {
  let attempts = 0;
  const svc = await service(t, {
    send: () => {
      attempts++;
      if (attempts === 1) return Response.json({ message: "invalid" }, { status: 400 });
      if (attempts === 2) throw new Error("socket closed");
      return accepted();
    },
  });
  assert.equal((await svc.internal()).status, 400);
  const unknown = await svc.internal();
  assert.equal(unknown.status, 500);
  assert.equal((await unknown.json()).code, "EMAIL_DELIVERY_UNKNOWN");
  assert.equal((await svc.internal()).status, 200);
  assert.equal((await svc.internal()).status, 200);
  assert.equal(svc.sends.length, 3);
  const keys = svc.sends.map(init => JSON.parse(init.body).headers.idempotencyKey);
  assert.match(keys[0], /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/);
  assert.equal(new Set(keys).size, 1);
  assert.equal((await svc.internal({ recipients: ["other@test.invalid"] })).status, 200);
  assert.notEqual(JSON.parse(svc.sends.at(-1).body).headers.idempotencyKey, keys[0]);
});

test("a running scheduled send excludes concurrent attempts but an abandoned receipt can recover", async t => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const svc = await service(t, { send: async () => { started.resolve(); await gate.promise; return accepted(); } });
  const first = svc.internal();
  await started.promise;
  try {
    assert.equal((await svc.internal()).status, 409);
    assert.equal(svc.sends.length, 1);
  } finally {
    gate.resolve();
  }
  assert.equal((await first).status, 200);
  svc.db.prepare("UPDATE email_delivery SET message_id = NULL").run();
  assert.equal((await svc.internal()).status, 200);
  assert.equal(svc.sends.length, 2);
  assert.equal(svc.db.prepare("SELECT message_id FROM email_delivery").get().message_id, "accepted");
});

test("a provider duplicate without a message ID is never reported as a confirmed send or a definite refusal", async t => {
  const svc = await service(t, {
    send: () => Response.json({ code: "duplicate_parameter" }, { status: 400 }),
  });
  const result = await svc.internal();
  assert.equal(result.status, 500);
  const report = await result.json();
  assert.equal(report.code, "EMAIL_DELIVERY_UNKNOWN");
  assert.deepEqual(report.uncertainRecipients, message.recipients);
  assert.equal(svc.db.prepare("SELECT COUNT(*) AS n FROM email_delivery").get().n, 0);
});

test("account reads coalesce, stay separate by key and remain conservative across expiry", async () => {
  let now = 0;
  const reads = [];
  const quota = createQuota({
    now: () => now,
    readCredits: key => {
      const deferred = Promise.withResolvers();
      reads.push({ key, ...deferred });
      return deferred.promise;
    },
  });
  const first = quota.reserve("a", 1);
  const second = quota.reserve("a", 1);
  const other = quota.reserve("b", 1);
  assert.deepEqual(reads.map(r => r.key), ["a", "b"]);
  reads[1].resolve(1);
  reads[0].resolve(1);
  const hold = await first;
  assert.equal((await second).remaining, 0);
  (await other).settle(0);
  now += 60_001;
  const refresh = quota.remaining("a");
  hold.settle(1);
  reads[2].resolve(1);
  assert.equal(await refresh, 0);
  assert.equal((await quota.reserve("a", 1)).settle, undefined);
});

test("changing the API key during the lookup stops the old send", async t => {
  const began = Promise.withResolvers();
  const deferred = Promise.withResolvers();
  const svc = await service(t, {
    account: init => {
      if (init.headers["api-key"] === "key-b") return credits(2);
      began.resolve();
      return deferred.promise;
    },
  });
  const pending = svc.post();
  await began.promise;
  svc.configure({ brevo_api_key: "key-b" });
  deferred.resolve(credits(2));
  assert.equal((await pending).status, 503);
  assert.equal(svc.sends.length, 0);
  assert.equal((await svc.post()).status, 200);
  assert.equal(svc.sends[0].headers["api-key"], "key-b");
});

test("test mail and normal mail share transport, but only normal messages enter history", async t => {
  const svc = await service(t);
  const testSend = () => svc.client.post("/api/test-email", { cookie, body: { recipient: message.recipients[0] } });
  assert.equal((await testSend()).status, 200);
  assert.equal((await svc.post()).status, 200);
  assert.equal(svc.lookups.length, 1);
  const [trial, actual] = svc.sends.map(request => JSON.parse(request.body));
  assert.deepEqual(trial.sender, actual.sender);
  assert.deepEqual(trial.to, actual.to);
  assert.match(trial.subject, /테스트/);
  assert.equal(trial.htmlContent.split("<body")[0], actual.htmlContent.split("<body")[0]);
  assert.ok(svc.sends.every(request => request.signal instanceof AbortSignal));
  assert.equal(svc.db.prepare("SELECT COUNT(*) AS n FROM email_log").get().n, 1);
});

test("SENS test sends use the current configuration and recognize interrupted responses", async t => {
  const calls = [];
  const svc = await service(t, {
    smsRequest(options, callback) {
      const response = new EventEmitter();
      response.statusCode = 202;
      const request = new EventEmitter();
      request.setTimeout = ms => { assert.equal(ms, 5000); };
      request.write = data => calls.push({ path: options.path, body: JSON.parse(data) });
      request.end = () => {
        callback(response);
        if (calls.length === 1) response.emit("aborted");
        response.emit("end");
      };
      return request;
    },
  });
  svc.configure({
    naver_cloud_sms_service_id: "a", naver_cloud_access_key: "mock",
    naver_cloud_secret_key: "mock", phone_number_sms_sender: "01000000000",
  });
  const send = () => svc.client.post("/api/test-sms", { cookie, body: { recipient: "01000000001" } });
  assert.equal((await send()).status, 500);
  svc.configure({ naver_cloud_sms_service_id: "b" });
  assert.equal((await send()).status, 200);
  assert.deepEqual(calls.map(c => c.path), ["/sms/v2/services/a/messages", "/sms/v2/services/b/messages"]);
  assert.deepEqual(calls[1].body.messages, [{ to: "01000000001" }]);
});

test("a lost HTTP response during a Documents reminder is recovered by receipt without resending", async t => {
  const svc = await service(t);
  const dir = mkdtempSync(path.join(tmpdir(), "fsk-mail-"));
  const year = currentCompetitionYear();
  const ids = [];
  const docs = createDocumentsApp({
    dbPath: path.join(dir, "documents.db"), uploadsDir: path.join(dir, "uploads"),
    enableNotificationScheduler: false, teamStore: { moduleEntries: () => ({}) },
    emailFetch: async (url, init) => {
      ids.push(JSON.parse(init.body).deliveryId);
      const response = await fetch(svc.baseUrl + new URL(url).pathname, init);
      if (ids.length === 1) {
        await response.text();
        throw new Error("response lost");
      }
      return response;
    },
  });
  t.after(async () => {
    await docs.drain();
    docs.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  docs.db.prepare(`INSERT INTO session(name,start_at,end_at,late_end_at,year,created_by)
    VALUES ('Test','2000-01-01','2099-01-01','',?,'test')`).run(year);
  docs.db.prepare("INSERT INTO session_team(session_id,team_num) VALUES (1,7)").run();
  docs.db.prepare("INSERT INTO student_team(email,team_num,year) VALUES (?,7,?)").run(message.recipients[0], year);
  docs.db.prepare("INSERT INTO scheduled_notification(session_id,type,scheduled_at) VALUES(1,'session_open','2000-01-01')").run();
  await docs.processScheduledNotifications();
  const audit = docs.db.prepare("SELECT detail FROM logs WHERE level='warn' AND action='schedule.session_open'").get();
  assert.equal(JSON.parse(audit.detail).failed[0].uncertain, true);
  await docs.processScheduledNotifications();
  assert.deepEqual(ids, Array(2).fill(`${year}:1:session_open:1`));
  assert.equal(svc.sends.length, 1);
  assert.equal(docs.db.prepare("SELECT sent FROM scheduled_notification").get().sent, 1);
});

test("backup validation accepts pre-receipt schemas and rejects missing migrated receipts without writing", async t => {
  const { db } = await service(t);
  assertSupportDatabaseSchema(db, "email");
  db.exec("SAVEPOINT broken");
  db.exec("DELETE FROM schema_migrations WHERE name = 'email.delivery_receipts.v1'");
  assert.throws(() => assertSupportDatabaseSchema(db, "email"), /email_delivery/);
  db.exec("ROLLBACK TO broken; RELEASE broken");
  db.exec("DROP TABLE email_delivery");
  assert.throws(() => assertSupportDatabaseSchema(db, "email"), /email_delivery/);
  db.exec("DELETE FROM schema_migrations WHERE name = 'email.delivery_receipts.v1'");
  db.pragma("query_only = ON");
  assertSupportDatabaseSchema(db, "email");
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='email_delivery'").get(), undefined);
});
