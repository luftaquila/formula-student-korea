import { it } from "node:test";
import assert from "node:assert/strict";
import { boothOccupancy, startQueue } from "./fixture.mjs";
import { createInspectionQueue } from "../e2e/helpers/inspection-queue.mjs";
import { TEST_USERS } from "../e2e/helpers/auth.mjs";
import { makeAuthCookie } from "../helpers/test-utils.mjs";

async function queueScenarios(t) {
  const fixture = await startQueue();
  t.after(fixture.close);
  const operator = makeAuthCookie(TEST_USERS.operationsOperator);
  const manager = makeAuthCookie(TEST_USERS.operationsManager);
  const get = async path => {
    const response = await fixture.client.get(`/api/admin/${path}`, { cookie: operator });
    assert.equal(response.status, 200);
    return response.json();
  };
  return {
    scenario: () => createInspectionQueue("electric", { baseUrl: `${fixture.baseUrl}/api`, operator, manager }),
    booths: async () => (await get("booths/electric")).map(b => b.occupied_by),
    waiting: async () => (await get("inspection/electric")).map(entry => entry.num),
    command: async (path, num) => {
      const res = await fixture.client.post(`/api/admin/${path}`, { cookie: operator, body: { num } });
      assert.equal(res.status, 200);
    },
    history: async () => (await get("history/status")).electric ?? [],
    penalties: async () => (await get("penalties")).map(row => row.num),
    exit: num => fixture.client.post(`/api/admin/booths/electric/${num}/exit`, {
      cookie: operator, body: boothOccupancy(fixture.db, "electric", num),
    }),
  };
}

it("failed registration never transfers another scenario's queue or booth to cleanup", async t => {
  const { scenario, booths, waiting } = await queueScenarios(t);
  const other = scenario();
  await other.register(1);
  await other.enter(1);
  await other.register(2);
  const own = scenario();
  await assert.rejects(own.register(2), /register/);
  await own.cleanup();
  assert.deepEqual(await booths(), [1]);
  assert.deepEqual(await waiting(), [2]);
});

it("after a partial failure cleanup cancels only its waiting teams and restores its own expansion", async t => {
  const { scenario, booths, waiting, history } = await queueScenarios(t);
  const other = scenario();
  await other.register(1);
  await other.enter(1);
  await other.register(2);
  const own = scenario();
  await own.ensureBooths(2);
  await own.register(3);
  await own.enter(3, 2);
  await own.register(4);
  await assert.rejects(own.enter(4, 1), /enter/);
  await own.cleanup();
  await own.cleanup();
  assert.deepEqual(await history(), [3]);
  assert.deepEqual(await booths(), [1]);
  assert.deepEqual(await waiting(), [2]);
});

it("a reused booth cannot be exited on behalf of its old occupant", async t => {
  const { scenario, booths, exit } = await queueScenarios(t);
  const own = scenario();
  await own.register(1);
  await own.enter(1);
  assert.equal((await exit(1)).status, 200);
  const other = scenario();
  await other.register(2);
  await other.enter(2);
  await own.cleanup();
  assert.deepEqual(await booths(), [2]);
});

it("cleanup follows a team entered or canceled by the operator UI, without clearing another team's penalty", async t => {
  const { scenario, booths, command, penalties } = await queueScenarios(t);
  const other = scenario();
  await other.register(3);
  await command("cancel/electric", 3);
  const own = scenario();
  await own.register(1);
  await command("booths/electric/1/enter", 1);
  await own.register(2);
  await command("cancel/electric", 2);
  await own.cleanup();
  assert.deepEqual(await booths(), [null]);
  assert.deepEqual(await penalties(), [3]);
});
