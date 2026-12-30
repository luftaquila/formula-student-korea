import test from "node:test";
import assert from "node:assert/strict";
import { effectScope, ref } from "vue";
import { useAccessEditor } from "../../auth/web/src/useAccessEditor.js";
import { useOpsContacts } from "../../auth/web/src/useOpsContacts.js";
import { adminRequest } from "../../auth/web/src/admin-api.js";
import { importSummary, parseUsers, serializeUsers } from "../../auth/web/src/user-csv.js";

test("account CSV handles headers, quoted records, Korean names and legacy exports", () => {
  const account = {
    email: "email@example.test", role: "official", realname: '한글, "이름"',
    phone: "010-0000-0000", affiliation: "학교\r\n팀", grants: ["queue.manage", "inspection.operate"],
  };
  const csv = serializeUsers([account]);
  assert.equal(csv[0], "\uFEFF");
  assert.deepEqual(parseUsers(csv), [account]);
  const summary = importSummary({ added: 3, skipped: 2, errors: [{ reason: "invalid" }] });
  assert.deepEqual(summary.match(/\d+/g), ["3", "2", "1"]);
  const legacy = parseUsers('\uFEFF"email@example.test","수정 무시",,한글,,\r"x@x.co",,student,,,\r\n');
  assert.deepEqual(legacy.map(u => [u.email, u.role, u.grants]), [
    ["email@example.test", "official", []], ["x@x.co", "student", []],
  ]);
  for (const text of ["", "\uFEFF", "email,name", '"not closed', '"a"x,b']) {
    assert.throws(() => parseUsers(text));
  }
  for (const prefix of ["=", "+", "-", "@", "\t", "\r", "\n", "  ="]) {
    const text = serializeUsers([{ ...account, realname: prefix + "test" }]);
    assert.ok(text.includes(`"'${prefix}test"`));
  }
});

test("admin requests surface text and JSON errors, revision conflicts, empty success and expired sessions", async (t) => {
  const requests = [];
  const current = { grants: [], permissions: [], accessRevision: 4 };
  const responses = [
    new Response("duplicate", { status: 400 }),
    Response.json({ message: "unavailable" }, { status: 503 }),
    Response.json({ code: "ACCESS_STALE_WRITE", current }, { status: 409 }),
    new Response(null, { status: 200 }),
    Response.json({ added: 1, skipped: 0, errors: [] }),
    new Response("unexpected"),
    new Response(null, { status: 401 }),
  ];
  globalThis.window = { location: { pathname: "/auth/applications" } };
  t.after(() => { delete globalThis.window; });
  t.mock.method(globalThis, "fetch", async (...args) => { requests.push(args); return responses.shift(); });
  await assert.rejects(adminRequest("/users", "POST", {}), /duplicate/);
  await assert.rejects(adminRequest("/users"), /unavailable/);
  await assert.rejects(adminRequest("/users/4/access", "PUT", { expectedRevision: 3 }), error => {
    assert.equal(error.status, 409);
    assert.deepEqual(error.data.current, current);
    return true;
  });
  assert.equal(await adminRequest("/users/4", "PATCH", { active: false }), null);
  assert.equal(requests[3][0], "/api/users/4");
  assert.deepEqual(JSON.parse(requests[3][1].body), { active: false });
  assert.deepEqual(await adminRequest("/users/bulk", "POST", {}), { added: 1, skipped: 0, errors: [] });
  await assert.rejects(adminRequest("/users"), /서버 응답/);
  assert.equal(window.location.href, undefined);
  await assert.rejects(adminRequest("/applications"));
  assert.equal(window.location.href, "/auth/api/login?redirect=%2Fauth%2Fapplications");
});

test("access edits use only enabled grants and preserve the selection and fresh revision on conflict", async (t) => {
  const users = ref([
    { id: 1, role: "official", grants: ["queue.manage", "files.access"], accessRevision: 3 },
    { id: 2, role: "official", grants: ["queue.manage", "inspection.manage"], accessRevision: 7 },
    { id: 3, role: "student", grants: [], accessRevision: 0 },
  ]);
  const selectedIds = ref(new Set([1, 2, 3]));
  const reloads = [], changes = [], notices = [];
  const current = { accessRevision: 8, permissions: [], grants: [] };
  const request = async (url, method, body) => {
    if (url === "/access/catalog") return {
      accessControls: [], permissions: [{ key: "queue.manage" }, { key: "inspection.manage" }],
    };
    changes.push({ url, method, body });
    if (changes.length === 1) throw Object.assign(new Error("stale"), {
      status: 409, data: { code: "ACCESS_STALE_WRITE", stale: [{ id: 2, current }] },
    });
    if (changes.length === 2) throw new Error("outage");
  };
  const scope = effectScope();
  t.after(() => scope.stop());
  const editor = scope.run(() => useAccessEditor({
    users, selectedIds, request, reload: options => reloads.push(options),
    notyf: { error: e => notices.push(e), success: () => {} },
  }));
  editor.editAccess();
  assert.equal(editor.dialog.value, null);
  await editor.loadCatalog();
  editor.editAccess();
  assert.deepEqual(editor.dialog.value.common, ["queue.manage"]);
  assert.equal(editor.dialog.value.skipped, 1);
  assert.equal(editor.dialog.value.differ, true);
  await editor.saveAccess([]);
  assert.deepEqual(changes[0], {
    url: "/users/bulk/access", method: "PUT", body: {
      users: [{ id: 1, expectedRevision: 3 }, { id: 2, expectedRevision: 7 }], grants: [],
    },
  });
  assert.deepEqual(reloads, [{ keepSelection: true }]);
  assert.equal(users.value[1].accessRevision, 8);
  assert.equal(editor.dialog.value, null);
  editor.editAccess(users.value[1]);
  await editor.saveAccess([]);
  assert.ok(editor.dialog.value);
  await editor.saveAccess([]);
  assert.deepEqual(changes[2].body, { expectedRevision: 8, grants: [] });
  assert.deepEqual(notices, ["stale", "outage"]);
  assert.equal(editor.dialog.value, null);
});

test("contact drag cleans up pointer capture, events and scrolling on cancel, failure, success and disposal", async (t) => {
  const listeners = () => ({
    hooks: new Map(),
    addEventListener(type, fn) { this.hooks.set(type, fn); },
    removeEventListener(type, fn) { if (this.hooks.get(type) === fn) this.hooks.delete(type); },
  });
  const tbody = {
    ...listeners(), setPointerCapture(id) { this.captured = id; },
    hasPointerCapture(id) { return this.captured === id; },
    releasePointerCapture() { this.captured = null; },
  };
  const frames = new Set();
  globalThis.window = { ...listeners(), innerHeight: 500 };
  globalThis.document = { elementFromPoint: () => ({ closest: () => ({ dataset: { opsContactId: 2 } }) }) };
  globalThis.requestAnimationFrame = fn => { frames.add(fn); return fn; };
  globalThis.cancelAnimationFrame = fn => frames.delete(fn);
  const scope = effectScope();
  t.after(() => {
    scope.stop();
    for (const key of ["window", "document", "requestAnimationFrame", "cancelAnimationFrame"]) delete globalThis[key];
  });
  const users = ref([{ id: 1 }, { id: 2 }]);
  const orders = [], errors = [];
  const request = async (url, method, body) => {
    if (url === "/ops-contacts") return users.value;
    assert.equal(url, "/ops-contacts/reorder");
    orders.push(body.user_ids);
    if (orders.length === 1) throw new Error("failed");
  };
  const contacts = scope.run(() => useOpsContacts({ users, notyf: { error: e => errors.push(e) }, request }));
  await contacts.fetchOpsDisplay();
  const ids = () => contacts.opsDisplayUsers.value.map(user => user.id);
  const handle = { closest: selector => selector === "tbody" ? tbody : null };
  const event = { currentTarget: handle, pointerId: 9, preventDefault() {}, clientX: 50, clientY: 2 };
  function drag() {
    contacts.startOpsDrag(event, 1);
    assert.equal(tbody.captured, event.pointerId);
    window.hooks.get("pointermove")({ ...event, pointerId: 7 });
    assert.deepEqual(ids(), [1, 2]);
    window.hooks.get("pointermove")(event);
    assert.deepEqual(ids(), [2, 1]);
    assert.equal(frames.size, 1);
  }
  function checkIdle() {
    assert.equal(window.hooks.size + tbody.hooks.size + frames.size, 0);
    assert.equal(tbody.captured, null);
    assert.equal(contacts.opsDragUserId.value, null);
    assert.equal(contacts.opsOrderSaving.value, false);
  }
  for (const type of ["pointercancel", "blur", "lostpointercapture"]) {
    drag();
    (tbody.hooks.get(type) || window.hooks.get(type))(event);
    checkIdle();
    assert.deepEqual(ids(), [1, 2]);
  }
  assert.deepEqual(orders, []);
  drag();
  await window.hooks.get("pointerup")(event);
  checkIdle();
  assert.deepEqual(errors, ["failed"]);
  assert.deepEqual(ids(), [1, 2]);
  drag();
  await window.hooks.get("pointerup")(event);
  checkIdle();
  assert.deepEqual(ids(), [2, 1]);
  await contacts.fetchOpsDisplay();
  drag();
  scope.stop();
  checkIdle();
  assert.deepEqual(ids(), [1, 2]);
  assert.deepEqual(orders, [[2, 1], [2, 1]]);
});

test("admin tables retain source order, role ordering and selection of visible accounts", async () => {
  const { useAccountTable } = await import("../../auth/web/src/useAccountTable.js");
  const rows = ref([{ id: 1, role: "student", name: "Z" }, { id: 2, role: "admin", name: "a" }]);
  const table = useAccountTable(rows, "role", "desc");
  const applications = useAccountTable(rows);
  assert.equal(applications.sorted.value[0].id, 1);
  assert.equal(table.sorted.value[0].id, 2);
  table.handleSort("role");
  assert.equal(table.sorted.value[0].id, 1);
  table.handleSort("name");
  assert.equal(table.sorted.value[0].id, 2);
  table.toggleOne(2);
  assert.equal(table.allSelected.value, false);
  rows.value = [rows.value[1]];
  assert.equal(table.allSelected.value, true);
  table.toggleAll();
  assert.equal(table.selectedIds.value.size, 0);
});
