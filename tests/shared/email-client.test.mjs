import test from "node:test";
import assert from "node:assert/strict";
import { emailTimeoutMs, sendInternalEmail } from "../../shared/server/email-client.mjs";
import { createNotificationService } from "../../auth/server/services/notifications.mjs";
import { setupTestEnv, testSite, TEST_INTERNAL_SECRET } from "../helpers/test-utils.mjs";

setupTestEnv();
const message = { subject: "test", htmlContent: "hello", recipients: ["one@test.invalid"], source: "auth" };

test("internal requests allow the complete quota and delivery window and distinguish refusals from lost responses", async () => {
  assert.equal(emailTimeoutMs(1), 20_000);
  assert.equal(emailTimeoutMs(6), 30_000);
  const request = async (url, init) => {
    assert.ok(url.endsWith("/api/internal/send"));
    assert.equal(init.headers["X-Internal-Service"], TEST_INTERNAL_SECRET);
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(init.body), message);
    return Response.json({ code: "EMAIL_REJECTED", message: "disabled" }, { status: 503 });
  };
  assert.deepEqual(await sendInternalEmail(message, request), { ok: false, uncertain: false, error: "disabled" });
  for (const fetchFn of [
    () => Response.json({ success: true }),
    () => Response.json({ code: "EMAIL_DELIVERY_UNKNOWN" }, { status: 409 }),
    () => new Response("no upstream", { status: 502 }),
    () => { throw new Error("timeout"); },
  ]) {
    const result = await sendInternalEmail(message, fetchFn);
    assert.equal(result.ok, false);
    assert.equal(result.uncertain, true);
  }
});

test("Auth audits partial internal delivery without retrying the accepted recipient", async () => {
  const logs = [];
  let sent = 0;
  const service = createNotificationService({
    site: testSite(),
    logger: { warn: (...args) => logs.push(args) },
    fetchFn: async () => {
      sent++;
      return Response.json({
        success: true, messageId: "accepted", successCount: 1, failedCount: 1,
        failedRecipients: ["second@test.invalid"], uncertainRecipients: [],
      });
    },
  });
  await service.notifyNewUser(["first@test.invalid", "second@test.invalid"]);
  assert.equal(sent, 1);
  assert.equal(logs[0][1], "email.notify");
  assert.deepEqual(logs[0][2].failedRecipients, ["second@test.invalid"]);
});
