import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { h } from "vue";
import { createTestRenderer } from "../helpers/vue-renderer.mjs";
import { startServer, stopServer } from "../helpers/test-utils.mjs";
import modules from "../../competition/ui-modules.json" with { type: "json" };
import { currentCompetitionYear } from "../../shared/common/competition-year.mjs";

const clients = {
  entry: ["fetchYears", "/meta"],
  queue: ["fetchPublicQueues", "/queue/public/queues", "/queue/events"],
  registration: ["fetchStatus", "/registration/status?year=2026", `/registration/events?year=${currentCompetitionYear()}`],
  score: ["fetchScore", "/score/score?year=2026", "/score/score/events"],
  inspection: ["fetchSheetTemplate", "/inspection/sheet/template?year=2026", "/inspection/sheet/events"],
  traffic: ["fetchRecord", "/traffic/records/2026", "/traffic/events"],
  documents: ["fetchEntries", "/documents/entries?year=2026"],
};

for (const [name, directory] of Object.entries(modules)) {
  test(`the ${name} dev server accepts only versioned Competition endpoints`, async (t) => {
    const root = new URL(`../../competition/modules/${directory}/web/`, import.meta.url);
    const config = (await import(new URL("vite.config.js", root))).default;
    const { createServer } = await import(createRequire(root).resolve("vite"));
    const dev = config({ mode: "development" });
    assert.equal(config({ mode: "production" }).base, `/${name}/`);
    assert.equal(dev.server.proxy["/competition"].target, "http://localhost:9200");
    assert.equal(dev.server.proxy["/api"]?.target, undefined);
    const vite = await createServer({
      ...dev, configFile: false, root: fileURLToPath(root), logLevel: "silent",
      server: { ...dev.server, middlewareMode: true, hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true },
    });
    t.after(() => vite.close());
    const { server, baseUrl } = await startServer(http.createServer(vite.middlewares));
    t.after(() => stopServer(server));
    for (const path of ["/api", "/api/events?year=2026", `/${name}/api/list`]) {
      const response = await fetch(baseUrl + path, { headers: { Accept: "text/html" } });
      assert.equal(response.status, 404, path);
    }

    const requests = [], streams = [];
    t.mock.method(globalThis, "fetch", async url => { requests.push(url); return Response.json({ years: [] }); });
    const [action, endpoint, events] = clients[name];
    const api = await vite.ssrLoadModule(name === "traffic" ? "/src/composables/useApi.js" : "/src/api.js");
    await api[action](2026);
    assert.deepEqual(requests, ["/competition/api/v1" + endpoint]);
    if (!events) return;
    const original = { localStorage: globalThis.localStorage, EventSource: globalThis.EventSource };
    t.after(() => Object.assign(globalThis, original));
    globalThis.localStorage = { getItem: () => null };
    globalThis.EventSource = class {
      constructor(url) { streams.push(url); }
      addEventListener() {}
      close() {}
    };
    const stream = await vite.ssrLoadModule("/src/composables/useSSE.js");
    const app = createTestRenderer().createApp({
      setup() {
        (stream.useSSE || stream.useRegistrationSSE)();
        return () => h("div");
      },
    });
    app.mount({});
    app.unmount();
    assert.deepEqual(streams, ["/competition/api/v1" + events]);
  });
}

test("independent services keep their direct dev API proxies", async () => {
  for (const [name, port] of Object.entries({ auth: 9100, calendar: 11000, course: 10000, email: 9900 })) {
    const config = (await import(`../../${name}/web/vite.config.js`)).default;
    assert.equal(config({ mode: "development" }).server.proxy["/api"].target, `http://localhost:${port}`);
  }
});
