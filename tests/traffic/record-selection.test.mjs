import assert from "node:assert/strict";
import test from "node:test";
import { matchesWirelessSelection } from "../../competition/modules/traffic/lib/record-selection.mjs";

test("wireless verdicts require a confirmed team and event even without a saved row", () => {
  const entry = { id: 71, num: 7 };
  const session = { team: entry, event_name: "가속.1" };
  assert.equal(matchesWirelessSelection(null, entry, "가속/1"), false);
  assert.equal(matchesWirelessSelection(session, entry, " 가속/1 "), true);
  assert.equal(matchesWirelessSelection(session, entry, "가속/2"), false);
  assert.equal(matchesWirelessSelection(session, { id: 82, num: 8 }, "가속/1"), false);
  assert.equal(matchesWirelessSelection(session, { id: 82, num: 7 }, "가속/1"), false);
});

test("a wireless record card belongs to the selected team's saved row", () => {
  const entry = { id: 82, num: 8 };
  const record = { num: 8, name: "FSK 2026 가속", rowid: 1 };
  const session = { team: entry, event_name: "가속", saved_record_name: record.name, saved_record_rowid: 1 };
  assert.equal(matchesWirelessSelection(session, entry, "가속", record), true);
  for (const change of [{ num: 7 }, { rowid: 2 }, { name: "FSK 2026 테스트" }]) {
    assert.equal(matchesWirelessSelection(session, entry, "가속", { ...record, ...change }), false);
  }
});
