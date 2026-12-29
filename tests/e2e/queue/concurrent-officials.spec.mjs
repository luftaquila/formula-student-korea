import { test, expect } from "@playwright/test";
import { storageStatePath } from "../helpers/utils.mjs";
import { createInspectionQueue } from "../helpers/inspection-queue.mjs";
import { openQueue } from "../helpers/queue-page.mjs";

const chassis = { type: "chassis", name: "섀시" };

test.describe("Concurrent officials simultaneous booth ops", () => {
  const queue = createInspectionQueue(chassis.type);
  test.use({ storageState: storageStatePath("operationsOperator") });
  test.afterEach(() => queue.cleanup());

  test("two officials see booth updates from each other via SSE", async ({ browser, page }) => {
    await queue.ensureBooths(2);
    await queue.register(10);
    await queue.register(20);

    const other = await browser.newContext({ storageState: storageStatePath("operationsOperator") });
    try {
      const pages = [page, await other.newPage()];
      await Promise.all(pages.map(view => openQueue(view, chassis)));
      for (const view of pages) {
        await expect(view.locator(".queue-item .entry-num", { hasText: /^10$/ })).toBeVisible();
        await expect(view.locator(".queue-item .entry-num", { hasText: /^20$/ })).toBeVisible();
      }

      await queue.enter(10, 1);
      await queue.enter(20, 2);
      for (const view of pages) {
        await expect(view.locator(".booth-team-num", { hasText: /^10$/ })).toBeVisible({ timeout: 10000 });
        await expect(view.locator(".booth-team-num", { hasText: /^20$/ })).toBeVisible({ timeout: 10000 });
      }

      await queue.exit(1);
      for (const view of pages) {
        await expect(view.locator(".booth-team-num", { hasText: /^10$/ })).toHaveCount(0, { timeout: 10000 });
        await expect(view.locator(".booth-team-num", { hasText: /^20$/ })).toBeVisible();
      }
    } finally {
      await other.close();
    }
  });
});
