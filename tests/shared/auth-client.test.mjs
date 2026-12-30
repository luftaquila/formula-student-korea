import assert from "node:assert/strict";
import { test } from "node:test";
import { createRemoteUserValidator, createRemoteDeviceValidator } from "../../shared/server/express-setup.mjs";
import { setupTestEnv } from "../helpers/test-utils.mjs";

setupTestEnv();

const user = { id: 41, role: "official", realname: "Lee", permissions: ["score.operate"], accessRevision: 2 };
const device = { id: "d4f6b72a-20e9-4856-aa16-456d23e9e7d1", name: "Kiosk", scope: "kiosk.queue.register" };

for (const [kind, factory, body] of [
  ["human", createRemoteUserValidator, user],
  ["device", createRemoteDeviceValidator, device],
]) {
  test(`only a complete 200 from Auth confirms a ${kind} principal`, async (t) => {
    let status = 200;
    let data = body;
    t.mock.method(globalThis, "fetch", async () => Response.json(data, { status }));
    const validate = factory();
    assert.deepEqual(await validate("subject"), { valid: true, ...body });
    for (status of [201, 202, 500]) {
      const result = await validate("subject");
      assert.equal(result.valid, false, `status ${status}`);
      assert.equal(result.transient, true);
    }
    status = 404;
    const missing = await validate("subject");
    assert.ok(!missing.valid && !missing.transient);
    status = 200;
    for (data of [
      {}, { ...body, id: 0 }, { ...body, id: " " },
      { ...body, id: kind === "human" ? device.id : user.id },
      kind === "human" ? { ...body, role: null } : { ...body, scope: "admin" },
    ]) {
      const malformed = await validate("subject");
      assert.ok(!malformed.valid && malformed.transient);
    }
  });
}

test("directory requests reject malformed users and non-200 successes", async () => {
  const { fetchInternalUsers } = await import("../../shared/server/auth-client.mjs");
  const users = [{ ...user, email: "user@example.org", active: 1 }];
  const mock = async (url, options) => {
    assert.match(url, /\/api\/internal\/users$/);
    assert.ok(options.headers["X-Internal-Service"]);
    assert.equal(options.redirect, "error");
    assert.ok(options.signal);
    return Response.json(users);
  };
  assert.deepEqual(await fetchInternalUsers(mock), users);
  for (const row of [null, {}, { ...users[0], active: "0" }]) {
    await assert.rejects(fetchInternalUsers(async () => Response.json([row])));
  }
  await assert.rejects(fetchInternalUsers(async () => Response.json(users, { status: 201 })));
});
