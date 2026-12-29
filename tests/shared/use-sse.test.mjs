import assert from "node:assert/strict";
import test from "node:test";
import { createTestRenderer } from "../helpers/vue-renderer.mjs";
import { h, nextTick, ref } from "vue";

import { createSSEConnection } from "../../shared/browser/useSSE.js";

test("reactive SSE permission starts and stops the connection without leaking subscribers", async () => {
  const previousEventSource = globalThis.EventSource;
  const instances = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      instances.push(this);
    }
    addEventListener() {}
    close() { this.closed = true; }
  }
  globalThis.EventSource = FakeEventSource;

  const enabled = ref(false);
  const connection = createSSEConnection("/inspection/events");
  const renderer = createTestRenderer();
  const app = renderer.createApp({
    setup() {
      connection.useSSE(enabled);
      return () => h("div");
    },
  });

  try {
    app.mount({ children: [] });
    assert.equal(instances.length, 0);

    enabled.value = true;
    await nextTick();
    assert.equal(instances.length, 1);
    assert.equal(instances[0].closed, false);

    enabled.value = false;
    await nextTick();
    assert.equal(instances[0].closed, true);

    enabled.value = true;
    await nextTick();
    assert.equal(instances.length, 2);
    app.unmount();
    assert.equal(instances[1].closed, true);
  } finally {
    app.unmount();
    if (previousEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = previousEventSource;
  }
});

test("invalid initial frames retry once and retired connections cannot replace the last snapshot", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0);
  const previous = globalThis.EventSource;
  const sources = [];
  class Source extends EventTarget {
    constructor() {
      super();
      sources.push(this);
    }
    close() { this.closed = true; }
    send(name, data) { this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) })); }
  }
  globalThis.EventSource = Source;
  const connection = createSSEConnection("/queue/events", data => Array.isArray(data?.items));
  const seen = [];
  for (const event of ["init", "queue"]) {
    connection.on(event, e => seen.push(JSON.parse(e.data)));
  }
  const app = createTestRenderer().createApp({
    setup() {
      connection.useSSE();
      return () => h("div");
    },
  });
  app.mount({ children: [] });
  t.after(() => {
    app.unmount();
    if (previous === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = previous;
  });

  sources[0].send("init", {});
  sources[0].onerror();
  assert.equal(connection.connected.value, false);
  assert.equal(sources[0].closed, true);
  assert.deepEqual(seen, []);
  t.mock.timers.tick(1000);
  assert.equal(sources.length, 2);
  sources[1].send("init", { items: [] });
  assert.equal(connection.connected.value, true);
  sources[1].onerror();
  t.mock.timers.tick(1000);
  sources[2].send("init", null);
  assert.equal(connection.connected.value, false);
  t.mock.timers.tick(2000);
  assert.equal(sources.length, 4);
  sources[3].send("init", { items: [3] });
  sources[1].send("queue", { items: [1] });
  sources[2].send("init", { items: [2] });
  assert.deepEqual(seen, [{ items: [] }, { items: [3] }]);
  assert.equal(connection.connected.value, true);
  connection.disconnect();
  t.mock.timers.tick(30000);
  assert.equal(sources.length, 4);
});
