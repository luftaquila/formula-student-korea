import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import { storageStatePath, waitForPageReady, scoreTable } from "../helpers/utils.mjs";
import { createInspectionQueue } from "../helpers/inspection-queue.mjs";
import { getAuthCookie, BASE_URL } from "../helpers/auth.mjs";
import { completeInspectionCategory, restoreInspectionAnswers } from "../helpers/inspection.mjs";

const YEAR = currentCompetitionYear();
const INSPECTION_TYPE = "noise";
const TEAM_NUM = 32;

test.describe("Full journey: Queue -> Inspection -> Score", () => {
  test.use({ storageState: storageStatePath("admin") });

  const queue = createInspectionQueue(INSPECTION_TYPE);
  const headers = { "Content-Type": "application/json", Cookie: getAuthCookie("admin") };
  const completionChanges = [];
  let originalResult;
  let category;

  async function setResult(result) {
    const response = await fetch(`${BASE_URL}/competition/api/v1/inspection/sheet/category-result`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ year: YEAR, team_num: TEAM_NUM, category_id: category.id, result }),
    });
    expect(response.status).toBe(200);
  }

  test.beforeAll(async () => {
    // Get category ID by name
    const templateRes = await fetch(`${BASE_URL}/competition/api/v1/inspection/sheet/template?year=${YEAR}`, {
      headers: { Cookie: getAuthCookie("admin") },
    });
    const template = await templateRes.json();
    category = template.find((c) => c.name === "전기 검차");
    expect(category).toBeDefined();
  });

  test.afterEach(() => queue.cleanup());
  test.afterEach(async () => {
    try {
      if (originalResult !== undefined) await setResult(originalResult);
    } finally {
      await restoreInspectionAnswers({ year: YEAR, teamNum: TEAM_NUM, changes: completionChanges });
    }
  });

  test("queue registration flows through inspection to score dashboard", async ({ page }) => {
    await queue.register(TEAM_NUM);
    await queue.enter(TEAM_NUM);
    await queue.exit();

    const sheet = await fetch(`${BASE_URL}/competition/api/v1/inspection/sheet/data/${YEAR}/${TEAM_NUM}`, { headers });
    expect(sheet.status).toBe(200);
    const previous = (await sheet.json()).results[category.id] || "";
    await completeInspectionCategory({ year: YEAR, teamNum: TEAM_NUM, category, changes: completionChanges });
    await setResult("PASS");
    originalResult = previous;

    await page.goto("/score");
    await waitForPageReady(page);

    const table = scoreTable(page);
    await expect(table).toBeVisible({ timeout: 10000 });

    // Enable inspection columns if hidden
    const inspectionCheckbox = page.locator(".filter-bar").locator("label.filter-checkbox").filter({ hasText: "검차" }).locator("input[type='checkbox']");
    if (!(await inspectionCheckbox.isChecked())) {
      await inspectionCheckbox.check();
    }

    // Verify this spec's team shows a PASS badge for 전기 검차.
    const teamRow = table.locator("tr.team-row").filter({ hasText: "중앙대학교" });
    await expect(teamRow).toBeVisible();
    await expect(async () => {
      const badge = teamRow.locator(".badge-success");
      await expect(badge).toContainText("PASS");
    }).toPass({ timeout: 10000 });
  });
});
