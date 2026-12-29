import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compile, nextTick, reactive } from "vue";
import { parse } from "vue/compiler-sfc";
import { createTestRenderer } from "../helpers/vue-renderer.mjs";
import { uploadSubmission } from "../../competition/modules/documents/web/src/uploadSubmission.js";

const root = new URL("../../competition/modules/documents/web/src/", import.meta.url);

test("navigating to another session disposes the previous file selection or edit form", async t => {
  const source = readFileSync(new URL("App.vue", root), "utf8");
  const route = reactive({ path: "/session/1", query: {} });
  const mounted = [];
  const app = createTestRenderer().createApp({
    setup: () => ({ title: "", route }),
    render: compile(parse(source).descriptor.template.content),
  });
  app.component("NavMenu", () => null);
  app.component("SonnerToaster", () => null);
  app.component("RouterView", {
    setup() {
      mounted.push(route.path);
      return () => null;
    },
  });
  app.mount({});
  t.after(() => app.unmount());
  route.query.year = 2026;
  await nextTick();
  assert.deepEqual(mounted, ["/session/1"]);
  for (const path of ["/session/2", "/admin/session/2/edit", "/admin/session/3/edit"]) {
    route.path = path;
    await nextTick();
    assert.equal(mounted.at(-1), path);
  }
});


test("only an acknowledged submission completes an upload, even with a 200 error page", async t => {
  const original = globalThis.XMLHttpRequest;
  let pending;
  globalThis.XMLHttpRequest = class {
    upload = {};
    open(method, url) { this.method = method; this.url = url; }
    send(body) { this.body = body; pending = this; }
  };
  t.after(() => {
    if (original) globalThis.XMLHttpRequest = original;
    else delete globalThis.XMLHttpRequest;
  });
  const progress = [];
  function submit() {
    const form = new FormData();
    const result = uploadSubmission("/api/sessions/17/submit", form, value => progress.push(value));
    assert.equal(pending.method, "POST");
    assert.equal(pending.url, "/api/sessions/17/submit");
    assert.equal(pending.body, form);
    return result;
  }
  for (const [status, text] of [[200, "<html>"], [200, "{}"], [200, '{"id":0}'], [204, ""], [409, "changed"]]) {
    const upload = submit();
    Object.assign(pending, { status, responseText: text });
    pending.onload();
    await assert.rejects(upload, status === 409 ? /changed/ : /제출/);
  }
  const upload = submit();
  pending.upload.onprogress({ lengthComputable: true, loaded: 3, total: 4 });
  Object.assign(pending, { status: 200, responseText: JSON.stringify({ id: 71, submitted_at: "2026-01-01" }) });
  pending.onload();
  await upload;
  assert.deepEqual(progress, [75]);
  for (const type of ["onerror", "onabort", "ontimeout"]) {
    const failed = submit();
    pending[type]();
    await assert.rejects(failed);
  }
});
