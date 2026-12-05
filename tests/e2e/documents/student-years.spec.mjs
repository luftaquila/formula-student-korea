import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import { storageStatePath, waitForPageReady } from "../helpers/utils.mjs";

const YEAR = currentCompetitionYear();
const NEXT_YEAR = YEAR + 1;
const SESSION_NAME = "E2E 테스트 세션";
const API = "/competition/api/v1/documents";

// The shared student stays mapped to the current year only, so the other student
// specs keep their default list. Only this page sees an added next-year mapping.
async function exposeNextYearMapping(page) {
  await page.route((url) => url.pathname === `${API}/sessions`, async (route) => {
    const requestedYear = new URL(route.request().url()).searchParams.get("year");
    if (requestedYear === String(YEAR)) {
      const response = await route.fetch();
      const json = await response.json();
      await route.fulfill({ response, json: { ...json, years: [NEXT_YEAR, YEAR] } });
      return;
    }
    // Without a year the server lists the latest mapped year.
    await route.fulfill({
      json: { team: { team_num: 1, year: NEXT_YEAR }, years: [NEXT_YEAR, YEAR], sessions: [] },
    });
  });
  await page.route(
    (url) => url.pathname === `${API}/entries` && url.searchParams.get("year") === String(NEXT_YEAR),
    (route) => route.fulfill({
      json: { 1: { univ: "Next University", team: "Next Team", type: null, active: true } },
    }),
  );
}

test.describe("Documents student years", () => {
  test.use({ storageState: storageStatePath("student") });

  test("hides the year selector when only one year is mapped", async ({ page }) => {
    await page.goto("/documents");
    await waitForPageReady(page);

    await expect(page.locator(".session-card").filter({ hasText: SESSION_NAME })).toBeVisible();
    await expect(page.getByTestId("documents-student-year")).toHaveCount(0);
  });

  test("switches mapped years and keeps the year after visiting a session", async ({ page }) => {
    await exposeNextYearMapping(page);
    await page.goto("/documents");
    await waitForPageReady(page);

    const yearSelect = page.getByTestId("documents-student-year");
    await expect(yearSelect).toHaveValue(String(NEXT_YEAR));
    const yearOptions = await yearSelect.locator("option").evaluateAll((options) =>
      options.map((option) => Number(option.value)),
    );
    expect(yearOptions).toEqual([NEXT_YEAR, YEAR]);
    await expect(page.locator(".card-header h3").first()).toContainText("Next University");
    await expect(page.getByText("현재 열린 제출 세션이 없습니다.")).toBeVisible();

    await yearSelect.selectOption(String(YEAR));
    await expect(page).toHaveURL(new RegExp(`[?&]year=${YEAR}(?:&|$)`));
    await expect(page.locator(".card-header h3").first()).toContainText("SNU Racing");
    const sessionCard = page.locator(".session-card").filter({ hasText: SESSION_NAME });
    await expect(sessionCard).toBeVisible();

    await sessionCard.click();
    await expect(page.locator("h3").first()).toContainText(SESSION_NAME);
    await page.locator(".back-btn").click();

    await expect(page).toHaveURL(new RegExp(`[?&]year=${YEAR}(?:&|$)`));
    await expect(yearSelect).toHaveValue(String(YEAR));
    await expect(sessionCard).toBeVisible();
  });
});
