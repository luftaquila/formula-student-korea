import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import { storageStatePath, scoreTable } from "../helpers/utils.mjs";
import { createInspectionQueue } from "../helpers/inspection-queue.mjs";
import { openQueue } from "../helpers/queue-page.mjs";
import { completeInspectionCategory, restoreInspectionAnswers, reviewCategory } from "../helpers/inspection.mjs";

const year = currentCompetitionYear();
const teamNum = 32;
const inspection = { type: "electric", name: "전기" };
const sheet = "/competition/api/v1/inspection/sheet";

test.use({ storageState: storageStatePath("admin") });

test("a booth links to the team's inspection sheet and the scoreboard receives result changes", async ({ page }) => {
  const queue = createInspectionQueue(inspection.type);
  const template = await page.request.get(sheet + "/template?year=" + year);
  expect(template.status()).toBe(200);
  const category = (await template.json()).find(item => item.name === "전기 검차");
  expect(category).toBeDefined();
  const entryNumber = new RegExp("^" + teamNum + "$");
  const changes = [];
  let previous;
  async function setResult(result) {
    const review = result === "PASS" ? await reviewCategory(page, year, teamNum, category) : null;
    const response = await page.request.put(sheet + "/category-result", {
      data: { year, team_num: teamNum, category_id: category.id, result, ...review },
    });
    expect(response.status()).toBe(200);
  }

  try {
    await queue.register(teamNum);
    await queue.enter(teamNum);
    await openQueue(page, inspection);
    const booth = page.locator(".booth-card").filter({
      has: page.locator(".booth-team-num", { hasText: entryNumber }),
    });
    await booth.getByRole("button", { name: "검차", exact: true }).click();
    await expect(page).toHaveURL("/inspection/" + year + "/" + teamNum + "?category=" + category.id);
    await expect(page.locator(".tabs .tab.active")).toContainText(category.name);
    await queue.exit();

    const data = await page.request.get(sheet + "/data/" + year + "/" + teamNum);
    expect(data.status()).toBe(200);
    previous = (await data.json()).results[category.id] || "";
    await completeInspectionCategory({ year, teamNum, category, changes });
    await setResult("PASS");

    const connected = page.waitForResponse("**/competition/api/v1/score/score/events");
    await page.goto("/score");
    expect((await connected).status()).toBe(200);
    const table = scoreTable(page);
    await page.locator(".filter-bar label.filter-checkbox").filter({ hasText: "검차" }).getByRole("checkbox").check();
    const header = table.locator("th.col-inspection").filter({ hasText: category.name });
    await expect(header).toBeVisible();
    const column = await header.evaluate(cell => cell.cellIndex);
    const row = table.locator("tr.team-row").filter({ has: page.locator(".entry-num", { hasText: entryNumber }) });
    const result = row.locator("td").nth(column);
    await expect(result).toHaveText("PASS");
    await setResult("FAIL");
    await expect(result).toHaveText("FAIL");
  } finally {
    try {
      if (previous !== undefined) await setResult(previous);
    } finally {
      await Promise.all([restoreInspectionAnswers({ year, teamNum, changes }), queue.cleanup()]);
    }
  }
});
