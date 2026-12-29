import { test, expect } from "@playwright/test";
import { storageStatePath } from "../helpers/utils.mjs";
import { getAuthCookie } from "../helpers/auth.mjs";
import { createInspectionQueue } from "../helpers/inspection-queue.mjs";

// Entry 96 shares the tilting queue with the lookup spec (entry 95).
const TYPE = "tilting";
const STATE_NUM = 96;

test.describe("Queue public scoping", () => {
  const queue = createInspectionQueue(TYPE, { manager: getAuthCookie("admin") });
  test.afterEach(() => queue.cleanup());

  test("public booth read endpoints return 200 unauthenticated", async ({ request }) => {
    const all = await request.get("/competition/api/v1/queue/booths/all");
    expect(all.status()).toBe(200);
    const allBody = await all.json();
    expect(allBody[TYPE]).toBeDefined();
    expect(Array.isArray(allBody[TYPE])).toBe(true);

    const byType = await request.get(`/competition/api/v1/queue/booths/${TYPE}`);
    expect(byType.status()).toBe(200);
    expect(Array.isArray(await byType.json())).toBe(true);

    // Invalid type is a 400 even on the public endpoint.
    const bad = await request.get("/competition/api/v1/queue/booths/not-a-type");
    expect(bad.status()).toBe(400);
  });

  test("state lookup is entry-only and the retired phone POST stays unavailable", async ({ request }) => {
    await queue.register(STATE_NUM);

    const state = await request.get(`/competition/api/v1/queue/state/${STATE_NUM}`);
    expect(state.status()).toBe(200);
    expect((await state.json()).queues.length).toBeGreaterThan(0);

    const retired = await request.post(`/competition/api/v1/queue/state/${STATE_NUM}`, {
      data: { phone: 1234567890 },
    });
    expect(retired.status()).toBe(404);
  });

  // NOTE: the /api/state/:num rate-limit (429) path is intentionally NOT tested
  // here. The limiter is keyed on the proxy IP (Caddy strips X-Forwarded-For) and
  // resets only every 60s, so a 31-call burst would trip it for the WHOLE queue
  // project and spuriously 429 the public-status specs running on the other
  // worker. Not worth the cross-file flake for a P3 path.

  test("per-inspection settings are readable by official (200)", async ({ browser }) => {
    const ctx = await browser.newContext({ storageState: storageStatePath("operationsOperator") });
    try {
      const request = ctx.request;

      const response = await request.get(`/competition/api/v1/queue/admin/settings/${TYPE}`);
      expect(response.status()).toBe(200);
      const settings = await response.json();
      expect(typeof settings.sms).toBe("boolean");
      expect(typeof settings.smsRank).toBe("number");
      expect(typeof settings.cancelPenalty).toBe("number");
    } finally {
      await ctx.close();
    }
  });
});
