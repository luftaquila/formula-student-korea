import test from "node:test";
import assert from "node:assert/strict";
import { createEventService } from "../../calendar/server/services/events.mjs";

test("invalid seconds cannot roll an event into another day", () => {
  const { normalizeDateTime, normalizeRangeBound } = createEventService({});
  assert.equal(normalizeDateTime("2026-12-31 23:59:59"), "2026-12-31T14:59:59.000Z");
  for (const zone of ["", "Z", "+09:00"]) {
    for (const ss of ["60", "99"]) {
      const value = `2026-12-31T23:59:${ss}${zone}`;
      assert.equal(normalizeDateTime(value), null);
      assert.equal(normalizeDateTime(value, { allDay: true }), null);
      assert.equal(normalizeRangeBound(value), null);
    }
  }
});

import { calendarTime, eventFields, paddedRange, todayInSeoul } from "../../calendar/web/src/calendar-date.js";

test("the KST date, timed events and grid padding survive year boundaries in any browser zone", (t) => {
  const original = process.env.TZ;
  t.after(() => { process.env.TZ = original; });
  for (const zone of ["UTC", "America/Los_Angeles", "Asia/Seoul"]) {
    process.env.TZ = zone;
    assert.equal(String(todayInSeoul("2026-12-31T15:05:00Z")), "2027-01-01");
    assert.deepEqual(paddedRange("2026-12-01", "2026-12-31"), { timeMin: "2026-11-24", timeMax: "2027-01-07" });
    assert.deepEqual(eventFields("2026-12-31T15:05:00Z"), { date: "2027-01-01", time: "00:05" });
    assert.deepEqual(eventFields(calendarTime("2026-12-31T08:05:00-07:00")), { date: "2027-01-01", time: "00:05" });
    assert.equal(String(calendarTime("2026-12-31")), "2026-12-31");
  }
});
