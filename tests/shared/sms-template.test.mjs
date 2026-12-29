import assert from "node:assert/strict";
import test from "node:test";

import {
  SMS_SHORT_NAME_MAX_BYTES,
  inspectionLastCallSms,
  inspectionQueueRankSms,
  registrationQueueRankSms,
  smsByteLength,
  smsTestMessage,
} from "../../shared/common/sms-template.mjs";
import { INSPECTIONS } from "../../competition/modules/queue/server/constants.mjs";

test("queue SMS includes site, year and call details within the 90-byte limit", () => {
  const shortName = "가".repeat(SMS_SHORT_NAME_MAX_BYTES / 2);
  const base = { shortName, year: 2027, num: 999, rank: 42 };
  function check(message, ...parts) {
    assert.ok(message.startsWith("[" + shortName + " 2027]\n"), message);
    assert.ok(smsByteLength(message) <= 90, message);
    for (const part of parts) assert.ok(message.includes(part), message);
  }

  check(smsTestMessage(shortName, base.year), "테스트");
  check(registrationQueueRankSms(base), "999", "등록", "42");
  for (const inspection of Object.values(INSPECTIONS)) {
    check(inspectionQueueRankSms({ ...base, inspection }), "999", inspection, "42");
    check(inspectionLastCallSms({ ...base, inspection }), "999", inspection, "입차", "페널티");
  }
});
