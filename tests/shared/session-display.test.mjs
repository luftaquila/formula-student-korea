import test from "node:test";
import assert from "node:assert/strict";
import { nextTick } from "vue";

test("visible tabs retain their last display on outages, ignore older sessions and clear on sign-out", async (t) => {
  const admin = { name: "Admin", role: "admin" };
  const official = { name: "Official", role: "official", permissions: [] };
  const listeners = new Map();
  globalThis.document = {
    cookie: "fsk_user=" + encodeURIComponent(JSON.stringify(admin)),
    visibilityState: "visible",
    addEventListener: (key, listener) => listeners.set(key, listener),
  };
  t.after(() => { delete globalThis.document; });
  const { user, isAdmin, refreshUser } = await import("../../shared/browser/officialsStore.js");
  assert.equal(isAdmin.value, true);
  const pending = Promise.withResolvers();
  const responses = [pending.promise, Response.json(official), new Response(null, { status: 503 })];
  t.mock.method(globalThis, "fetch", async () => responses.shift());
  const stale = refreshUser();
  await refreshUser();
  assert.equal(isAdmin.value, false);
  pending.resolve(Response.json(admin));
  await stale;
  assert.deepEqual(user.value, official);
  await listeners.get("visibilitychange")();
  await nextTick();
  assert.deepEqual(user.value, official);
  responses.push(Response.json(admin, { status: 201 }), new Response(null, { status: 401 }));
  await refreshUser();
  assert.equal(isAdmin.value, false);
  await refreshUser();
  assert.equal(user.value, null);
});
