import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import { expectNotification, scoreTable, storageStatePath, waitForPageReady } from "../helpers/utils.mjs";

const YEAR = currentCompetitionYear();

test.describe("Score export", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("XLSX export downloads a file from score dashboard", async ({ page }) => {
    await page.goto("/score");
    await waitForPageReady(page);

    // Find the XLSX export button
    const xlsxBtn = page.locator(".action-buttons button.action-link").filter({ hasText: "XLSX" });
    await expect(xlsxBtn).toBeVisible();
    await expect(page.locator(".action-buttons button.action-link").filter({ hasText: "CSV" })).toHaveCount(0);

    await expect(xlsxBtn).toBeEnabled();
    const latest = page.waitForResponse(`**/competition/api/v1/score/score?year=${YEAR}`);
    const downloadPromise = page.waitForEvent("download");
    await xlsxBtn.click();
    expect((await latest).ok()).toBe(true);
    const download = await downloadPromise;

    // Verify the downloaded file name contains the year and xlsx extension
    expect(download.suggestedFilename()).toContain(String(YEAR));
    expect(download.suggestedFilename()).toMatch(/\.xlsx$/);
  });

  test("blocks export until a pending manual score has settled", async ({ page }) => {
    const release = Promise.withResolvers();
    const url = "**/competition/api/v1/score/score/manual";
    await page.route(url, async route => {
      await release.promise;
      await route.fulfill({ status: 503 });
    });
    await page.goto("/score");
    const bonus = scoreTable(page).locator("tbody tr.team-row").first().locator("input.manual-input").nth(1);
    const download = page.locator(".action-buttons button.action-link").filter({ hasText: "XLSX" });
    const before = await bonus.inputValue();
    const sent = page.waitForRequest(url);
    await bonus.fill(before === "77" ? "78" : "77");
    await bonus.blur();
    try {
      await sent;
      await expect(download).toBeDisabled();
    } finally {
      release.resolve();
    }
    await expectNotification(page, "error", "점수 저장에 실패했습니다.");
    await expect(bonus).toHaveValue(before);
    await expect(download).toBeEnabled();
  });

  test("blocks the endurance export while a verdict is being saved", async ({ page }) => {
    const url = "**/competition/api/v1/score/score/endurance";
    const release = Promise.withResolvers();
    await page.route(url, async (route) => {
      await release.promise;
      await route.fulfill({ status: 503 });
    });
    await page.goto("/score/endurance");
    const download = page.getByRole("button", { name: "XLSX" });
    await expect(download).toBeEnabled();
    const sent = page.waitForRequest(url);
    await page.locator(".endurance-table .status-btn").first().click();
    try {
      await sent;
      await expect(download).toBeDisabled();
    } finally {
      release.resolve();
    }
    await expectNotification(page, "error", "저장에 실패했습니다.");
    await expect(download).toBeEnabled();
  });

  test("exports fresh endurance inputs and scores after a failed calculation", async ({ page }) => {
    await page.goto("/score/endurance");
    await waitForPageReady(page);

    // Find the XLSX export button on the endurance page
    const xlsxBtn = page.locator(".action-buttons button.action-link").filter({ hasText: "XLSX" });
    await expect(xlsxBtn).toBeVisible();
    await expect(page.locator(".action-buttons button.action-link").filter({ hasText: "CSV" })).toHaveCount(0);

    await expect(xlsxBtn).toBeEnabled();
    const score = `**/competition/api/v1/score/score?year=${YEAR}`;
    await page.route(score, route => route.fulfill({ status: 503 }), { times: 1 });
    await xlsxBtn.click();
    await expectNotification(page, "error", "데이터를 가져올 수 없습니다.");

    const latestScore = page.waitForResponse(score);
    const latestInputs = page.waitForResponse(`**/competition/api/v1/score/score/endurance?year=${YEAR}`);
    const downloadPromise = page.waitForEvent("download");
    await xlsxBtn.click();
    expect((await latestScore).ok()).toBe(true);
    expect((await latestInputs).ok()).toBe(true);
    const download = await downloadPromise;

    // Verify the downloaded file name
    expect(download.suggestedFilename()).toContain(String(YEAR));
    expect(download.suggestedFilename()).toMatch(/\.xlsx$/);
  });
});
