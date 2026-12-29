import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import { storageStatePath, scoreTable } from "../helpers/utils.mjs";

const YEAR = currentCompetitionYear();

test.describe("Endurance DSQ -> Score dashboard exclusion", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("shows and clears DSQ in the team's endurance column", async ({ page }) => {
    const update = async status => {
      const response = await page.request.put("/competition/api/v1/score/score/endurance", {
        data: { year: YEAR, team_num: 20, field: "status", value: status },
      });
      expect(response.status()).toBe(200);
    };
    const table = scoreTable(page);
    const row = table.locator("tr.team-row").filter({ hasText: "고려대학교" });
    let endurance;
    try {
      await update("DSQ");
      await page.goto("/score");
      const header = table.locator("th.col-event").filter({ hasText: "내구" });
      const index = await header.evaluate(cell => cell.cellIndex);
      endurance = row.locator("td").nth(index);
      await expect(endurance).toContainText("DSQ");
    } finally {
      await update(null);
    }
    await page.reload();
    await expect(endurance).toBeVisible();
    await expect(endurance).not.toContainText("DSQ");
  });
});
