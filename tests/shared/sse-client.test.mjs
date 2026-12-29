import { test } from "node:test";
import assert from "node:assert/strict";
import { openSse } from "../helpers/sse.mjs";

function mockStream(t, chunks) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  t.mock.method(globalThis, "fetch", async () => new Response(body, {
    headers: { "Content-Type": "text/event-stream" },
  }));
}

test("the SSE test client keeps event names and UTF-8 across chunks and skips heartbeats", async t => {
  const payload = Buffer.from('event: init\ndata: {}\n\n: heartbeat\n\nevent: entries\ndata: {"team":"서울"}\n\nevent: entries\ndata: {"team":"부산"}\n\n');
  const name = payload.indexOf('data: {"team"');
  const char = payload.indexOf("서울") + 1;
  mockStream(t, [payload.subarray(0, name), payload.subarray(name, char), payload.subarray(char)]);
  const stream = await openSse("http://test.invalid/events");
  t.after(stream.close);
  assert.equal((await stream.nextEvent()).event, "init");
  assert.deepEqual(await stream.next("entries"), { team: "서울" });
  assert.deepEqual(await stream.next("entries"), { team: "부산" });
});

test("a premature disconnect or invalid JSON fails the pending SSE assertion", async t => {
  mockStream(t, [Buffer.from("event: init\ndata: {}\n\n")]);
  const ended = await openSse("http://test.invalid/events");
  t.after(ended.close);
  await assert.rejects(ended.next("entries"), /ended/);
  mockStream(t, [Buffer.from("event: init\ndata: bad json\n\n")]);
  const malformed = await openSse("http://test.invalid/events");
  t.after(malformed.close);
  await assert.rejects(malformed.next("init"), SyntaxError);
});
