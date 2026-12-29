import { test, expect } from "@playwright/test";
import { storageStatePath } from "../helpers/utils.mjs";
import { getAuthCookie, BASE_URL } from "../helpers/auth.mjs";
import { createInspectionQueue } from "../helpers/inspection-queue.mjs";
import { openPublicEntry, openQueue } from "../helpers/queue-page.mjs";

const report = { type: "report", name: "보고서" };
const adminUrl = `${BASE_URL}/competition/api/v1/queue/admin`;

test.describe("Queue SSE real-time sync", () => {
  const queue = createInspectionQueue(report.type);
  test.afterEach(() => queue.cleanup());

  test("registration reflects in public queue status page", async ({ page }) => {
    const team = await openPublicEntry(page, report, 32);
    await expect(team).toHaveCount(0);
    await queue.register(32);
    await expect(team).toBeVisible({ timeout: 10000 });
  });

  test.describe("operator", () => {
    test.use({ storageState: storageStatePath("operationsOperator") });

    test("registration in one context reflects in admin view", async ({ page }) => {
      await openQueue(page, report);
      const team = page.locator(".queue-item .entry-num", { hasText: /^32$/ });
      await expect(team).toHaveCount(0);
      await queue.register(32);
      await expect(team).toBeVisible({ timeout: 10000 });
    });

    test("active penalty modal reflects penalty changes from another client", async ({ page }) => {
      const settings = await fetch(`${adminUrl}/settings/report`, {
        headers: { Cookie: getAuthCookie("operationsManager") },
      });
      expect(settings.status).toBe(200);
      expect((await settings.json()).cancelPenalty).toBeGreaterThan(0);
      await openQueue(page, report);
      await page.getByRole("button", { name: "페널티", exact: true }).click();

      const modal = page.getByRole("dialog", { name: "현재 적용 중인 페널티" });
      const penaltyItem = modal
        .locator(".penalty-item")
        .filter({ hasText: "#32" })
        .filter({ hasText: report.name });
      await expect(modal).toBeVisible();
      await expect(penaltyItem).toHaveCount(0);

      await queue.register(32);
      const headers = { "Content-Type": "application/json", Cookie: getAuthCookie("operationsOperator") };
      const cancel = await fetch(`${adminUrl}/cancel/report`, {
        method: "POST", headers, body: JSON.stringify({ num: 32 }),
      });
      expect(cancel.status).toBe(200);
      await expect(penaltyItem).toBeVisible({ timeout: 10000 });
      const clear = await fetch(`${adminUrl}/penalties/report/32`, { method: "DELETE", headers });
      expect(clear.status).toBe(200);
      await expect(penaltyItem).toHaveCount(0, { timeout: 10000 });
    });
  });
});
