import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import {
  expectCompactTeamIdentity, forceSSEReconnect, installSSEEventProbe, sseEventCount,
  storageStatePath, waitForPageReady,
} from "../helpers/utils.mjs";
import { completeInspectionCategory, restoreInspectionAnswers } from "../helpers/inspection.mjs";

const YEAR = currentCompetitionYear();

test.describe("Inspection summary dashboard", () => {
  test.use({ storageState: storageStatePath("operationsOperator") });

  test("renders team list with all seeded entries", async ({ page }) => {
    await page.goto("/inspection");
    await waitForPageReady(page);

    // Verify the page title/header
    await expect(page.locator("h3")).toContainText("검차 시트");

    // Verify entry count badge
    await expect(page.locator(".count-badge")).toHaveText("11개 팀");

    // Verify the table is visible
    const table = page.locator(".sheet-table");
    await expect(table).toBeVisible();

    // Verify all base and inspection-only seeded teams are in the table
    const rows = table.locator("tbody tr.clickable-row");
    await expect(rows).toHaveCount(11);

    // Verify specific team names
    await expect(table.locator("tbody")).toContainText("서울대학교");
    await expect(table.locator("tbody")).toContainText("한양대학교");
    await expect(table.locator("tbody")).toContainText("성균관대학교");
    await expect(table.locator("tbody")).toContainText("KAIST");
    await expect(table.locator("tbody")).toContainText("고려대학교");
  });

  test("renders category columns in the table header", async ({ page }) => {
    await page.goto("/inspection");
    await waitForPageReady(page);

    const table = page.locator(".sheet-table");
    const headers = table.locator("thead th");

    // Should have: compact 엔트리 identity + visible category columns
    // Seeded categories are "전기 검차" and "샤시 검차"
    await expect(headers.filter({ hasText: /^엔트리$/ })).toBeVisible();
    await expect(headers.filter({ hasText: "전기 검차" })).toBeVisible();
    await expect(headers.filter({ hasText: "샤시 검차" })).toBeVisible();
    await expect(page.locator(".sticky-freeze-line")).toHaveCount(0);
    await expect(table).not.toHaveAttribute("data-sticky-cols");
  });

  test("opens the selected category when a team result cell is clicked", async ({ page }) => {
    await page.goto("/inspection");
    await waitForPageReady(page);

    const table = page.locator(".sheet-table");
    const chassisHeader = table.locator("thead .col-result").filter({ hasText: "샤시 검차" });
    await expect(chassisHeader).toBeVisible();

    const row = table.locator("tbody tr.clickable-row").filter({ hasText: "서울대학교" });
    const categoryId = await chassisHeader.getAttribute("data-category-id");
    const cell = row.locator(`.col-result[data-category-id="${categoryId}"]`);
    await expect(cell).toBeVisible();
    await cell.click();

    await expect(page).toHaveURL(new RegExp(`/inspection/${YEAR}/1\\?category=${categoryId}$`));
    await expect(page.locator(".tabs .tab.active")).toContainText("샤시 검차");
  });

  test("remembers the selected vehicle type filter", async ({ page }) => {
    await page.goto("/inspection");
    await waitForPageReady(page);

    const filter = page.getByTestId("inspection-team-type-filter");
    const checkboxes = filter.locator('input[type="checkbox"]');
    const rows = page.locator(".sheet-table tbody tr.clickable-row");
    await expect(rows.first()).toBeVisible();
    const evCount = await rows.evaluateAll(elements => elements.filter(row => row.dataset.teamType === "EV").length);
    expect(evCount).toBeGreaterThan(0);
    await expect(checkboxes).not.toHaveCount(0);
    await expect(filter.locator('input[value="EV"]')).toBeChecked();

    for (const checkbox of await checkboxes.all()) {
      if (await checkbox.getAttribute("value") !== "EV") await checkbox.uncheck();
    }
    await expect(rows).toHaveCount(evCount);
    expect(await rows.evaluateAll(elements => elements.map(row => row.dataset.teamType))).toEqual(Array(evCount).fill("EV"));
    expect(JSON.parse(await page.evaluate(() => localStorage.getItem("inspection-team-type-filter")))).toMatchObject({ EV: true });

    await page.reload();
    await waitForPageReady(page);
    await expect(filter.locator('input[value="EV"]')).toBeChecked();
    for (const checkbox of await filter.locator('input[type="checkbox"]:not([value="EV"])').all()) {
      await expect(checkbox).not.toBeChecked();
    }
    await expect(rows).toHaveCount(evCount);
  });

  test("refreshes missed results and pass rates when the stream reconnects", async ({ page }) => {
    await installSSEEventProbe(page, ["init"]);
    let result = "PASS";
    await page.route("**/competition/api/v1/inspection/sheet/summary?*", (route) => route.fulfill({
      json: {
        categories: [{ id: 1, name: "검차" }],
        teams: { 1: { inspectors: {}, results: { 1: result } } },
      },
    }));
    await page.goto("/inspection");
    await expect.poll(() => sseEventCount(page, "init")).toBeGreaterThan(0);
    const table = page.locator(".sheet-table");
    await expect(table.getByText("PASS", { exact: true })).toBeVisible();
    result = "FAIL";
    await forceSSEReconnect(page);
    await expect(table.getByText("FAIL", { exact: true })).toBeVisible();
    await expect(table.locator(".category-pass-rate")).toHaveText(/^0% \(0\//);
  });

  test("calculates category pass rates from the currently filtered teams", async ({ page }) => {
    await page.route("**/competition/api/v1/inspection/sheet/summary?*", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const category = body.categories[0];
      category.excluded_types = [];
      for (const team of Object.values(body.teams)) {
        team.results ||= {};
        team.results[category.id] = "";
      }
      // A fresh summary contains only teams with saved inspection state. Build
      // the one result this scenario needs instead of depending on another
      // spec to have mutated team 1 first.
      body.teams[1] ||= { inspectors: {}, results: {} };
      body.teams[1].results[category.id] = "PASS";
      await route.fulfill({ response, json: body });
    });

    const summaryLoaded = page.waitForResponse(
      (response) => response.url().includes("/competition/api/v1/inspection/sheet/summary?") && response.status() === 200,
    );
    await page.goto("/inspection");
    await summaryLoaded;
    await waitForPageReady(page);

    const rows = page.locator(".sheet-table tbody tr.clickable-row");
    const passRate = page.locator(".sheet-table thead .category-pass-rate").first();
    await expect(rows.first()).toBeVisible();
    const initialCount = await rows.count();
    await expect(passRate).toHaveText(`${Math.round(100 / initialCount)}% (1/${initialCount})`);

    const evCount = await rows.evaluateAll(elements => elements.filter(row => row.dataset.teamType === "EV").length);
    await page.getByTestId("inspection-team-type-filter").locator('input[value="CV"]').uncheck();
    expect(evCount).toBeLessThan(initialCount);
    await expect(rows).toHaveCount(evCount);
    await expect(passRate).toHaveText(`${Math.round(100 / evCount)}% (1/${evCount})`);

    await page.locator('input[placeholder="엔트리 / 학교 / 팀명"]').fill("한양대학교");
    await expect(rows).toHaveCount(1);
    await expect(passRate).toHaveText("0% (0/1)");
  });

  test("hides a category column when the active filters leave no applicable teams", async ({ page }) => {
    let hiddenCategoryId;
    let remainingCategoryId;
    await page.route("**/competition/api/v1/inspection/sheet/summary?*", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      [hiddenCategoryId, remainingCategoryId] = body.categories.slice(0, 2).map(({ id }) => id);
      for (const category of body.categories) category.excluded_types = [];
      body.categories[0].excluded_types = ["CV"];
      await route.fulfill({ response, json: body });
    });

    const summaryLoaded = page.waitForResponse(
      (response) => response.url().includes("/competition/api/v1/inspection/sheet/summary?") && response.status() === 200,
    );
    await page.goto("/inspection");
    await summaryLoaded;
    await waitForPageReady(page);

    const table = page.locator(".sheet-table");
    const hiddenHeader = table.locator(`thead th.col-result[data-category-id="${hiddenCategoryId}"]`);
    await expect(hiddenHeader).toHaveCount(1);
    await expect(table.locator(`thead th.col-result[data-category-id="${remainingCategoryId}"]`)).toHaveCount(1);

    await page.getByTestId("inspection-team-type-filter").locator('input[value="EV"]').uncheck();
    await expect(table.locator("tbody tr.clickable-row")).not.toHaveCount(0);
    await expect(hiddenHeader).toHaveCount(0);
    await expect(table.locator(`tbody td.col-result[data-category-id="${hiddenCategoryId}"]`)).toHaveCount(0);
    await expect(table.locator(`thead th.col-result[data-category-id="${remainingCategoryId}"]`)).toHaveCount(1);
    await expect(page.getByTestId("inspection-team-sticky-header").locator(`[data-category-id="${hiddenCategoryId}"]`)).toHaveCount(0);
  });

  test("combines entry, team, and vehicle type into one compact mobile column", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto("/inspection");
    await waitForPageReady(page);

    const table = page.locator(".sheet-table");
    const stickyHeader = page.getByTestId("inspection-team-sticky-header");
    const row = table.locator("tbody tr.clickable-row").first();
    await expect(table.locator("thead .col-num")).toHaveText("엔트리");
    await expect(stickyHeader.locator(".sticky-header-cell.col-num")).toHaveText("엔트리");
    await expect(row.locator(".mobile-entry-univ")).toHaveText("서울대학교");
    await expect(row.locator(".mobile-entry-team")).toHaveText("SNU Racing");
    await expect(row.locator(".mobile-entry-type")).toHaveText("EV");
    await expectCompactTeamIdentity(table, {
      summary: ".entry-summary",
      fields: [".mobile-entry-type", ".mobile-entry-univ", ".mobile-entry-team"],
    });
    await expect(row.locator(".col-team")).toHaveCount(0);
    await expect(row.locator(".col-type")).toHaveCount(0);
  });

  test("uses the compact identity column on desktop too", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/inspection");
    await waitForPageReady(page);

    const table = page.locator(".sheet-table");
    const row = table.locator("tbody tr.clickable-row").first();
    await expect(row.locator(".mobile-entry-univ")).toBeVisible();
    await expect(row.locator(".mobile-entry-team")).toBeVisible();
    await expect(row.locator(".mobile-entry-type")).toBeVisible();
    await expect(row.locator(".col-team")).toHaveCount(0);
    await expect(row.locator(".col-type")).toHaveCount(0);
    await expectCompactTeamIdentity(table, {
      summary: ".entry-summary",
      fields: [".mobile-entry-type", ".mobile-entry-univ", ".mobile-entry-team"],
    });
  });

  test("keeps two inspector names readable on mobile and opens the full list only from the count", async ({ page }) => {
    const inspectors = ["김검차", "이검차", "박검차"];
    await page.route("**/competition/api/v1/inspection/sheet/summary?*", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const category = body.categories[0];
      body.teams[1] ||= { inspectors: {}, results: {} };
      body.teams[1].inspectors ||= {};
      body.teams[1].inspectors[category.id] = inspectors;
      await route.fulfill({ response, json: body });
    });

    await page.goto("/inspection");
    await waitForPageReady(page);
    const row = page.locator(".sheet-table tbody tr.clickable-row").filter({ hasText: "서울대학교" });
    await page.setViewportSize({ width: 320, height: 640 });
    const preview = row.getByText("김검차, 이검차", { exact: true });
    const toggle = row.getByRole("button", { name: /검차관 3명 전체 목록/ }).first();
    const popover = page.getByRole("dialog", { name: /전체 검차관/ });

    await expect(preview).toBeVisible();
    await expect(toggle).toHaveText("외 1명");
    await expect(popover).toBeHidden();
    expect(await preview.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const cell = element.closest("td").getBoundingClientRect();
      return [...range.getClientRects()].every(rect =>
        rect.left >= cell.left && rect.right <= cell.right
        && rect.top >= cell.top && rect.bottom <= cell.bottom);
    })).toBe(true);

    const rowHeight = (await row.boundingBox()).height;
    await toggle.click();
    await expect(popover).toBeVisible();
    for (const name of inspectors) await expect(popover.getByText(name, { exact: true })).toBeVisible();
    expect((await row.boundingBox()).height).toBe(rowHeight);
    await expect(page).toHaveURL(/\/inspection\/?$/);
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(popover).toBeVisible();
    await toggle.click();
    await expect(popover).toBeHidden();
    await toggle.click();
    await expect(popover).toBeVisible();
    await page.getByRole("heading", { name: "검차 시트" }).click();
    await expect(popover).toBeHidden();
    await preview.click();
    await expect(page).toHaveURL(new RegExp(`/inspection/${YEAR}/1\\?category=`));
    await expect(popover).toBeHidden();
  });

  test("shows category result badges after setting results", async ({ page, browser }) => {
    // Use a team this spec owns exclusively (연세대학교, #31) so a parallel
    // inspection spec mutating team 1's result can't clear the badge before
    // this assertion runs. The team is seeded, so it shows in the table.
    const TEAM = 31;
    const TEAM_UNIV = "연세대학교";

    const context = await browser.newContext({ storageState: storageStatePath("operationsOperator") });
    const apiPage = await context.newPage();

    // Get the template to find category IDs
    const templateRes = await apiPage.request.get(`/competition/api/v1/inspection/sheet/template?year=${YEAR}`);
    const template = await templateRes.json();
    const firstCategory = template[0];
    const firstCatId = firstCategory.id;
    const { changes: completionChanges, review } = await completeInspectionCategory({
      year: YEAR,
      teamNum: TEAM,
      category: firstCategory,
      profile: "operationsOperator",
    });

    // Set category result to PASS for the team
    await apiPage.request.put("/competition/api/v1/inspection/sheet/category-result", {
      data: { year: YEAR, team_num: TEAM, category_id: firstCatId, result: "PASS", ...review },
    });

    await context.close();

    // Now navigate to summary and verify the badge on this team's row
    await page.goto("/inspection");
    await waitForPageReady(page);

    const table = page.locator(".sheet-table");
    const teamRow = table.locator("tbody tr.clickable-row").filter({ hasText: TEAM_UNIV });
    const passBadge = teamRow.locator(".badge-success").first();
    await expect(passBadge).toContainText("PASS");
    await expect(teamRow.locator(".inspector-name").first()).toContainText("Operations Operator Real Name");

    // Clean up mutable values. Inspector participation intentionally remains as history.
    const cleanupCtx = await browser.newContext({ storageState: storageStatePath("operationsOperator") });
    const cleanupPage = await cleanupCtx.newPage();
    await cleanupPage.request.put("/competition/api/v1/inspection/sheet/category-result", {
      data: { year: YEAR, team_num: TEAM, category_id: firstCatId, result: "" },
    });
    await restoreInspectionAnswers({
      year: YEAR,
      teamNum: TEAM,
      changes: completionChanges,
      profile: "operationsOperator",
    });
    await cleanupCtx.close();
  });

  test("filters teams using search input", async ({ page }) => {
    await page.goto("/inspection");
    await waitForPageReady(page);

    const searchInput = page.locator('.filter-input[placeholder*="엔트리"]');
    const table = page.locator(".sheet-table");
    const rows = table.locator("tbody tr.clickable-row");

    // Search by university name
    await searchInput.fill("서울");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("서울대학교");

    // Search by team name
    await searchInput.fill("ACES");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("한양대학교");

    // Search by team number
    await searchInput.fill("10");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("KAIST");

    // Search with no results
    await searchInput.fill("존재하지않는팀");
    await expect(table.locator("tbody")).toContainText("팀 데이터가 없습니다");

    // Clear search restores all entries
    await searchInput.fill("");
    await expect(rows).toHaveCount(11);
  });

  test("navigates to team sheet on row click", async ({ page }) => {
    await page.goto("/inspection");
    await waitForPageReady(page);

    const table = page.locator(".sheet-table");

    // The compact identity cell opens the team sheet; category cells open that category.
    const firstRow = table.locator("tbody tr.clickable-row").first();
    await firstRow.locator(".col-num").click();

    // Should navigate to the sheet detail page
    await page.waitForURL(`**/inspection/${YEAR}/1`);
    await waitForPageReady(page);

    // Verify we're on the detail page
    await expect(page.locator(".team-header")).toContainText("#1");
    await expect(page.locator(".team-header")).toContainText("서울대학교");
  });

  test("shows empty badge placeholders for teams without results", async ({ page }) => {
    await page.goto("/inspection");
    await waitForPageReady(page);

    const table = page.locator(".sheet-table");

    // For teams without results, empty badges ("-") should be shown
    const emptyBadges = table.locator("tbody .badge-empty");
    const count = await emptyBadges.count();

    // All 5 teams * 2 categories = 10 total cells, all should be empty by default
    expect(count).toBeGreaterThanOrEqual(5);
  });
});
