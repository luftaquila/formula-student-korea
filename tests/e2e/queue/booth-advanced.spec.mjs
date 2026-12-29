import { test, expect } from "@playwright/test";
import { storageStatePath } from "../helpers/utils.mjs";
import { createInspectionQueue } from "../helpers/inspection-queue.mjs";
import { openQueue } from "../helpers/queue-page.mjs";
import { getAuthCookie, BASE_URL } from "../helpers/auth.mjs";

const INSPECTION_TYPE = "braking";

async function apiSetVisibility(type, hidden) {
  return fetch(`${BASE_URL}/competition/api/v1/queue/admin/inspection/${type}/visibility`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: getAuthCookie("operationsManager") },
    body: JSON.stringify({ hidden }),
  });
}

test.describe("Queue booth advanced features", () => {
  test.use({ storageState: storageStatePath("operationsManager") });

  const queue = createInspectionQueue(INSPECTION_TYPE);
  test.afterEach(() => queue.cleanup());

  test("hidden_from_register hides inspection from registration page", async ({ page }) => {
    expect((await apiSetVisibility("noise", true)).status).toBe(200);
    try {
      // Visit register page
      await page.goto("/queue/register");

      // Wait for inspection buttons to load
      await expect(page.locator(".inspection-btn").first()).toBeVisible({ timeout: 10000 });

      // Noise should NOT be visible in the registration buttons
      const buttonTexts = await page.locator(".inspection-btn").allTextContents();
      expect(buttonTexts.some((t) => t.includes("소음"))).toBe(false);

      // But noise should still appear in admin panel tabs
      await page.goto("/queue/admin");
      const tabs = page.locator(".tab");
      await expect(tabs.first()).toBeVisible({ timeout: 10000 });
      const tabTexts = await tabs.allTextContents();
      expect(tabTexts.some((t) => t.includes("소음"))).toBe(true);
    } finally {
      expect((await apiSetVisibility("noise", false)).status).toBe(200);
    }
  });

  test("multi-booth concurrent operation with 2 booths", async ({ page }) => {
    await queue.ensureBooths(2);
    await queue.register(30);
    await queue.register(31);
    await queue.enter(30, 1);
    await queue.enter(31, 2);
    await openQueue(page, { type: INSPECTION_TYPE, name: "제동" });
    await expect(page.locator(".booth-team-num", { hasText: /^30$/ })).toBeVisible();
    await expect(page.locator(".booth-team-num", { hasText: /^31$/ })).toBeVisible();
    await queue.exit(1);
    await queue.exit(2);
  });
});
