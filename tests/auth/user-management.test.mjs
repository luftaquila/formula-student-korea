import test from "node:test";
import assert from "node:assert/strict";
import { createAuthApp } from "../../auth/index.mjs";
import { createJWT } from "../../shared/server/express-setup.mjs";
import { PERMISSION_KEYS } from "../../shared/common/access-control.js";
import { makeAuthCookie, setupTestEnv, startTestApp, testSite, TEST_SECRET } from "../helpers/test-utils.mjs";

setupTestEnv();
const email = process.env.ADMIN_EMAIL = "admin@example.test";
const cookie = makeAuthCookie({ email, role: "admin", name: "Admin" });
const applicant = "applicant@example.test";
const applicantCookie = `fsk_applicant=${createJWT({ email: applicant, name: "Applicant", applicant: true }, TEST_SECRET, 3600)}`;
const profile = { realname: "  이름  ", phone: " 010-0000-0000 ", affiliation: " 소속 " };

async function fixture(t, options = {}) {
  const result = await startTestApp(createAuthApp, {
    site: testSite({ FEATURES: "entry" }), ...options,
  });
  t.after(result.close);
  return result;
}

test("application input rejects non-strings and keeps the edit route open after closing intake", async (t) => {
  const { client, db } = await fixture(t);
  const toggle = (open) => client.patch("/api/applications/config", { cookie, body: { open } });
  const apply = (method, body) => client[method]("/api/apply", { cookie: applicantCookie, body });
  assert.equal((await toggle(true)).status, 200);
  for (const method of ["post", "patch"]) {
    for (const [key, value] of [["phone", 123], ["realname", []], ["affiliation", {}], ["realname", "  "], ["phone", undefined]]) {
      assert.equal((await apply(method, { ...profile, [key]: value })).status, 400);
    }
    if (method === "post") {
      assert.equal((await apply("post", profile)).status, 201);
      assert.equal((await toggle(false)).status, 200);
      assert.equal((await apply("post", profile)).status, 403);
    } else {
      assert.equal((await apply("patch", { ...profile, realname: " 변경 " })).status, 200);
    }
  }
  assert.deepEqual(db.prepare("SELECT realname, phone, affiliation FROM applications").get(),
    { realname: "변경", phone: "010-0000-0000", affiliation: "소속" });
});

test("account and application selections reject ambiguous IDs and retain existing partial matches", async (t) => {
  const { client, db } = await fixture(t);
  const user = db.prepare("INSERT INTO users(email, role) VALUES ('u@test.invalid','student')").run().lastInsertRowid;
  const request = db.prepare("INSERT INTO applications(email, name, realname, phone, affiliation) VALUES (?, 'x', 'x', 'x', 'x')").run(applicant).lastInsertRowid;
  for (const [method, path, id, extra, expected] of [
    ["patch", "/api/users/bulk", user, { active: false }, { updated: 1 }],
    ["delete", "/api/users/bulk", user, {}, { deleted: 1 }],
    ["post", "/api/applications/approve", request, { role: "official" }, { added: 1, skipped: 0 }],
    ["delete", "/api/applications", request, {}, { deleted: 0 }],
  ]) {
    const send = (ids) => client[method](path, { cookie, body: { ids, ...extra } });
    for (const invalid of [id, true, [id], String(id), -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal((await send([id, invalid])).status, 400, `${method} ${path} ${JSON.stringify(invalid)}`);
    }
    assert.deepEqual(await (await send([id, 99999])).json(), expected);
  }
  assert.equal(db.prepare("SELECT role FROM users WHERE email = ?").get(applicant).role, "official");
});

test("bad profile types cannot activate users or abort other CSV rows", async (t) => {
  const { client, db } = await fixture(t);
  const id = db.prepare("INSERT INTO users(email, role, active) VALUES ('a@test.invalid','student',0)").run().lastInsertRowid;
  const role = "student";
  assert.equal((await client.post("/api/users", { cookie, body: { email: [], role } })).status, 400);
  for (const body of [{ active: "false" }, { realname: {} }, { phone: 1 }]) {
    assert.equal((await client.patch(`/api/users/${id}`, { cookie, body })).status, 400);
  }
  assert.equal((await client.patch("/api/users/bulk", { cookie, body: { ids: [id], active: "false" } })).status, 400);
  assert.equal(db.prepare("SELECT active FROM users WHERE id = ?").get(id).active, 0);
  const response = await client.post("/api/users/bulk", { cookie, body: { users: [
    null, { email: 2, role }, { email: "bad@test.invalid", phone: [], role },
    { email: "ok@test.invalid", role, ...profile },
  ] } });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual([data.added, data.errors.length, data.skipped], [1, 3, 0]);
});

test("admin listing reads grants once for 0, 1 or 100 officials, including stored disabled grants", async (t) => {
  const { db, client } = await fixture(t, { site: testSite({ FEATURES: "entry,queue,inspection,email" }) });
  const prepare = db.prepare.bind(db);
  let reads = 0;
  t.mock.method(db, "prepare", sql => {
    if (/FROM user_permission\b/i.test(sql)) reads++;
    return prepare(sql);
  });
  const insert = db.prepare("INSERT INTO users(email,role,access_revision) VALUES (?,?,?)");
  const grant = db.prepare("INSERT INTO user_permission(user_id,permission_key) VALUES (?,?)");
  insert.run("student@test.invalid", "student", 3);
  let count = 0;
  const observed = [];
  for (const size of [0, 1, 100]) {
    while (count < size) {
      const id = insert.run(`official${++count}@test.invalid`, "official", count).lastInsertRowid;
      grant.run(id, "registration.manage");
      if (count % 2) grant.run(id, "queue.operate");
    }
    reads = 0;
    const users = await (await client.get("/api/users", { cookie })).json();
    observed.push(reads);
    assert.equal(users.length, size + 2);
    assert.deepEqual(users[0].permissions, PERMISSION_KEYS);
    assert.equal(users[0].protected, true);
    assert.deepEqual(users[1].grants, []);
    for (const [index, official] of users.slice(2).entries()) {
      const extra = index % 2 ? [] : ["queue.operate"];
      assert.equal(official.accessRevision, index + 1);
      assert.deepEqual(official.grants, [...extra, "registration.manage"]);
      assert.deepEqual(official.permissions, [...extra, "registration.manage", "registration.operate"]);
    }
  }
  assert.deepEqual(observed, [0, 1, 1]);
});

test("access replacement rejects invalid sets and rolls back even after the first grant was inserted", async (t) => {
  const { db, client } = await fixture(t, { site: testSite({ FEATURES: "entry,queue,inspection,email" }) });
  const insert = db.prepare("INSERT INTO users(email,role) VALUES (?, 'official')");
  const targets = ["first@test.invalid", "second@test.invalid"].map(email =>
    ({ id: insert.run(email).lastInsertRowid, expectedRevision: 0 }));
  const grants = ["queue.manage"];
  const bulk = (users) => client.put("/api/users/bulk/access", { cookie, body: { users, grants } });
  assert.equal((await bulk([targets[0], targets[0]])).status, 400);
  assert.equal((await bulk([{ ...targets[0], expectedRevision: -1 }])).status, 400);
  assert.equal((await bulk([{ ...targets[0], id: -1 }])).status, 400);
  const missing = await bulk([targets[0], { id: 999, expectedRevision: 0 }]);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { code: "USER_NOT_FOUND", ids: [999] });
  db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON user_permission
    WHEN NEW.user_id = ${targets[1].id} BEGIN SELECT RAISE(ABORT, 'injected'); END`);
  assert.equal((await bulk(targets)).status, 500);
  assert.deepEqual(db.prepare("SELECT * FROM user_permission").all(), []);
  assert.equal(db.prepare("SELECT SUM(access_revision) AS total FROM users").get().total, 0);
  db.exec("DROP TRIGGER fail_second");
  const { users } = await (await bulk(targets)).json();
  const last = action => JSON.parse(db.prepare("SELECT detail FROM logs WHERE action = ? ORDER BY id DESC LIMIT 1").get(action).detail);
  const before = { grants: [], permissions: [], accessRevision: 0 };
  assert.deepEqual(last("user.bulk_access_update"), {
    before: users.map(({ email }) => ({ email, ...before })), grants, after: users,
  });
  const single = expectedRevision => client.put(`/api/users/${targets[0].id}/access`, { cookie, body: { grants: [], expectedRevision } });
  const { id, email, ...current } = users[0];
  assert.deepEqual(await (await single(0)).json(), { code: "ACCESS_STALE_WRITE", current });
  assert.deepEqual(await (await single(1)).json(), { ...before, accessRevision: 2 });
  assert.deepEqual(last("user.access_update"), { before: current, after: { ...before, accessRevision: 2 } });
});

test("the test app waits for a delayed account notification audit before closing its database", async (t) => {
  const pending = Promise.withResolvers();
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, options) =>
    String(url).endsWith("/api/internal/send") ? pending.promise : realFetch(url, options));
  const { client, service, db } = await fixture(t, { site: testSite() });
  const response = await client.post("/api/users", { cookie, body: { email: "wait@test.invalid", role: "official" } });
  assert.equal(response.status, 201);
  pending.resolve(new Response("unavailable", { status: 502 }));
  await service.drain?.();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM logs WHERE action = 'email.notify'").get().n, 1);
});
