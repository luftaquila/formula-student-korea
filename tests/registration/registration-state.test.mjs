import test from "node:test";
import assert from "node:assert/strict";
import { createRegistrationState, validStatus } from "../../competition/modules/registration/web/src/composables/registration-state.js";

const year = 2026;
const closed = { year, open: false, waiting: 8 };
const open = { year, open: true, waiting: 7 };
const errorMessage = error => error.message;

test("a complete registration event supersedes a delayed HTTP success or failure", async () => {
  for (const fail of [true, false]) {
    const old = Promise.withResolvers();
    const kiosk = createRegistrationState(year, { fetchStatus: () => old.promise, errorMessage });
    const request = kiosk.loadStatus();
    kiosk.receiveStatus(closed);
    if (fail) old.reject(new Error("offline"));
    else old.resolve(open);
    await request;
    assert.deepEqual(kiosk.status.value, closed);
    assert.equal(kiosk.statusError.value, "");
  }
});

test("registration status recovers after initial failure and year-only invalidations refresh just status", async () => {
  let requests = 0;
  const kiosk = createRegistrationState(year, {
    async fetchStatus() {
      if (++requests === 1) throw new Error("offline");
      return open;
    },
    fetchTeams: assert.fail,
    errorMessage,
  });
  for (const data of [null, { year }, { ...closed, waiting: -1 }, { ...closed, year: year + 1 }]) {
    assert.equal(validStatus(data, year), false);
  }
  await kiosk.loadStatus();
  assert.equal(kiosk.status.value, null);
  assert.equal(kiosk.statusError.value, "offline");
  kiosk.receiveStatus(closed);
  assert.deepEqual(kiosk.status.value, closed);
  assert.equal(kiosk.statusError.value, "");
  kiosk.receiveStatus({ year: year + 1 });
  assert.equal(requests, 1);
  await kiosk.receiveStatus({ year });
  assert.deepEqual(kiosk.status.value, open);
  assert.equal(requests, 2);
});

test("reconnect retries a failed roster, entries supersede in-flight loads and unmount invalidates them", async () => {
  const old = Promise.withResolvers();
  const pending = Promise.withResolvers();
  let requests = 0;
  const kiosk = createRegistrationState(year, {
    async fetchTeams() {
      switch (++requests) {
        case 1: throw new Error("offline");
        case 2: return old.promise;
        case 3: return { 42: { id: 2 } };
        case 4: return pending.promise;
        default: assert.fail("unexpected roster load");
      }
    },
    errorMessage,
  });
  await kiosk.loadTeams();
  assert.equal(kiosk.teamsError.value, "offline");
  const recovering = kiosk.recoverRoster();
  await kiosk.loadTeams();
  old.resolve({ 42: { id: 1 } });
  await recovering;
  assert.equal(kiosk.teams.value[42].id, 2);
  assert.equal(kiosk.teamsError.value, "");
  await kiosk.recoverRoster();
  assert.equal(requests, 3);
  const final = kiosk.loadTeams();
  kiosk.stop();
  pending.resolve({ 42: { id: 3 } });
  await final;
  assert.deepEqual(kiosk.teams.value, {});
});
