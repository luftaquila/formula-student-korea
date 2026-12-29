import test from "node:test";
import assert from "node:assert/strict";
import {
  useDocumentYear, dashboardForYear, sessionsForStudent,
} from "../../competition/modules/documents/web/src/useDocumentYear.js";

test("dashboard request count is independent of session count and a failed summary does not mean no targets", async () => {
  for (const count of [0, 10, 100]) {
    const paths = [];
    const view = useDocumentYear(year => dashboardForYear(year, {
      request: async path => {
        paths.push(path);
        if (path.includes("summary?year=2025")) throw new Error("summary unavailable");
        return Response.json(path.includes("summary") ? Array.from({ length: count }, (_, id) => ({
          id, teams: { 1: null, 2: { submitted_at: "2026-01-01" } },
        })) : []);
      },
      fetchAdminEntries: async () => ({ 1: {} }),
      fetchVehicleTypes: async () => [],
    }));
    await view.load(2026);
    assert.equal(paths.length, 3);
    assert.equal(view.data.value.sessions.length, count);
    assert.equal(view.failure.value, "");
    await view.load(2025);
    assert.equal(view.data.value, null);
    assert.equal(view.loading.value, false);
    assert.equal(view.failure.value, "summary unavailable");
  }
});

test("an obsolete second request and an old error cannot override a reselected year, even without a mapping", async () => {
  const old = Promise.withResolvers();
  const middle = Promise.withResolvers();
  const started = Promise.withResolvers();
  let mapped = true;
  const view = useDocumentYear(year => sessionsForStudent(year, {
    request: async url => {
      if (url.endsWith("2025")) return middle.promise;
      return Response.json({ team: mapped ? { year: 2026 } : null, years: [2026], sessions: [] });
    },
    fetchEntries: () => { started.resolve(); return old.promise; },
  }));
  const initial = view.load(2026);
  await started.promise;
  const delayed = view.load(2025);
  mapped = false;
  const last = view.load(2026);
  middle.reject(new Error("obsolete"));
  await Promise.all([last, delayed]);
  old.resolve({ 1: {} });
  await initial;
  assert.deepEqual(view.data.value, { team: null, years: [2026], sessions: [], entries: {} });
  assert.equal(view.failure.value, "");
  assert.equal(view.loading.value, false);
});
