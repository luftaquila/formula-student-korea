import { test, expect } from "@playwright/test";
import { storageStatePath } from "../helpers/utils.mjs";
import { createInspectionQueue } from "../helpers/inspection-queue.mjs";
import { openPublicEntry, openQueue } from "../helpers/queue-page.mjs";

const electric = { type: "electric", name: "전기" };

test.describe("Queue rank real-time updates via SSE", () => {
  const queue = createInspectionQueue(electric.type);
  test.afterEach(() => queue.cleanup());

  test("entering booth removes team from queue list in admin view via SSE", async ({ browser }) => {
    for (const num of [1, 2, 3]) await queue.register(num);

    const context = await browser.newContext({ storageState: storageStatePath("operationsOperator") });
    try {
      const page = await context.newPage();
      await openQueue(page, electric);
      const team = num => page.locator(".queue-item .entry-num", { hasText: new RegExp(`^${num}$`) });
      for (const num of [1, 2, 3]) await expect(team(num)).toBeVisible();

      await queue.enter(1);
      await expect(page.locator(".booth-team-num", { hasText: /^1$/ })).toBeVisible({ timeout: 10000 });
      await expect(team(1)).toHaveCount(0);
      await expect(team(2)).toBeVisible();
      await expect(team(3)).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test("public queue page receives SSE updates when queue changes", async ({ page }) => {
    const team = await openPublicEntry(page, electric, 2);
    await expect(team).toHaveCount(0);
    await queue.register(2);
    await expect(team).toBeVisible({ timeout: 10000 });
  });
});
