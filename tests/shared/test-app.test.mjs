import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { startTestApp } from "../helpers/test-utils.mjs";

function testService({ dbPath }) {
  fs.writeFileSync(dbPath, "");
  return {
    app: http.createServer((req, res) => res.end("ok")),
    db: { open: true, close() { this.open = false; } },
  };
}

test("test apps isolate parallel data and drain before closing once", async () => {
  const hooks = [];
  const a = await startTestApp((options) => {
    const service = testService(options);
    service.closeSse = () => hooks.push("sse");
    service.drain = async () => {
      await Promise.resolve();
      assert.ok(service.db.open);
      hooks.push("drain");
    };
    service.close = () => hooks.push("close");
    return service;
  }, {}, { initialize: () => hooks.push("init"), stop: () => hooks.push("stop") });
  const b = await startTestApp(testService);
  try {
    assert.notEqual(a.dbPath, b.dbPath);
    await Promise.all([a.close(), a.close()]);
    assert.deepEqual(hooks.sort(), ["close", "drain", "init", "sse", "stop"]);
    assert.equal(a.db.open, false);
    assert.equal(a.server.listening, false);
    assert.equal(fs.existsSync(a.directory), false);
    assert.equal(fs.existsSync(b.dbPath), true);
    assert.equal(await (await b.client.get("/")).text(), "ok");
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

test("later cleanup still runs after setup or teardown faults", async () => {
  let directory;
  await assert.rejects(startTestApp(testService, {}, {
    initialize: (service, paths) => {
      directory = paths.directory;
      throw new Error("init failed");
    },
  }), /init failed/);
  assert.equal(fs.existsSync(directory), false);
  const fixture = await startTestApp((options) => ({
    ...testService(options),
    drain: async () => { throw new Error("drain failed"); },
  }), {}, { stop: () => { throw new Error("stop failed"); } });
  await assert.rejects(fixture.close(), (error) => {
    assert.deepEqual(error.errors.map(e => e.message).sort(), ["drain failed", "stop failed"]);
    return true;
  });
  assert.equal(fixture.db.open, false);
  assert.equal(fixture.server.listening, false);
  assert.equal(fs.existsSync(fixture.directory), false);
});

test("a listener cleanup error does not leave the database or temporary directory behind", async () => {
  const fixture = await startTestApp(testService);
  fixture.server.closeAllConnections = () => { throw new Error("disconnect failed"); };
  await assert.rejects(fixture.close(), error => {
    assert.deepEqual(error.errors?.map(e => e.message), ["disconnect failed"]);
    return true;
  });
  assert.equal(fixture.db.open, false);
  assert.equal(fs.existsSync(fixture.directory), false);
});
