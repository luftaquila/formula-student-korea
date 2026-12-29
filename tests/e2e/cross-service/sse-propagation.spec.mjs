import { test, expect } from "@playwright/test";
import { storageStatePath, scoreTable } from "../helpers/utils.mjs";
import { trafficEntry } from "../helpers/traffic.mjs";

test.use({ storageState: storageStatePath("admin") });

test("successive traffic records update the corresponding score rows over SSE", async ({ page }) => {
  const connected = page.waitForResponse("**/competition/api/v1/score/score/events");
  await page.goto("/score");
  expect((await connected).status()).toBe(200);
  const table = scoreTable(page);
  const records = "/competition/api/v1/traffic/records";
  let created;
  try {
    for (const { num, result, displayed } of [
      { num: 10, result: 5432, displayed: "05.432" },
      { num: 2, result: 6789, displayed: "06.789" },
    ]) {
      const entry = await trafficEntry(num);
      const row = table.locator("tr.team-row").filter({ hasText: entry.univ });
      await expect(row).toBeVisible();
      const response = await page.request.post(records, {
        data: {
          name: "E2E SSE Test",
          data: { time: new Date().toISOString(), type: "가속", entry, result },
        },
      });
      expect(response.status()).toBe(201);
      created = (await response.json()).name;
      await expect(row).toContainText(displayed, { timeout: 10000 });
    }
  } finally {
    if (created) expect((await page.request.delete(records + "/" + encodeURIComponent(created))).status()).toBe(200);
  }
});
