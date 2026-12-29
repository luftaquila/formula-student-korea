import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCompetitionApp } from "../../competition/index.mjs";
import { currentCompetitionYear } from "../../shared/common/competition-year.mjs";
import { createClient, makeAuthCookie, setupTestEnv, startServer, stopServer, TRUST_JWT } from "../helpers/test-utils.mjs";

setupTestEnv();
const year = currentCompetitionYear();
const cookie = makeAuthCookie({ email: "admin@example.com", name: "Admin", role: "admin" });

function runtime(t, options) {
  const root = mkdtempSync(join(tmpdir(), "fsk-runtime-"));
  const created = createCompetitionApp({
    dbPath: join(root, "competition.db"), uploadRoot: join(root, "uploads"),
    validateUser: TRUST_JWT, enableNotificationScheduler: false, skipStaticValidation: true,
    ...options,
  });
  t.after(async () => {
    await created.close();
    rmSync(root, { force: true, recursive: true });
  });
  return created;
}

test("a failing subscriber never suppresses a later team notification or the committed response", async t => {
  const app = runtime(t);
  const { server, baseUrl } = await startServer(app.app);
  const client = createClient(baseUrl);
  const order = ["score", "queue", "registration", "inspection", "traffic"];
  const calls = [];
  let failing;
  for (const name of order) {
    app.modules[name].sourceEvent = (...args) => {
      calls.push([name, ...args.slice(-2)]);
      if (name === failing) throw new Error("consumer failed");
    };
  }
  try {
    for (const name of order) {
      failing = name;
      calls.length = 0;
      const res = await client.post("/competition/api/v1/vehicle-types?year=" + year, { cookie, body: { name, color: "red" } });
      assert.equal(res.status, 201);
      assert.deepEqual(calls.map(([n,e,d]) => [n,e,d.year]), order.map(n => [n,"entries",year]));
      const row = app.db.prepare("SELECT detail FROM logs WHERE action='team.change_notification' ORDER BY id DESC LIMIT 1").get();
      const detail = JSON.parse(row.detail);
      assert.deepEqual([detail.subscriber, detail.year], [name, year]);
    }
    assert.equal(app.db.prepare("SELECT count(*) AS n FROM logs WHERE action='team.change_notification'").get().n, order.length);
  } finally {
    await stopServer(server);
  }
});
