import { test, expect } from "@playwright/test";
import { storageStatePath } from "../helpers/utils.mjs";

test.use({ storageState: storageStatePath("admin") });

test.describe("Log date range and text search filters", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/auth/logs");
  });

  test("date range filter narrows log results", async ({ page }) => {
    // Verify the date inputs exist
    const fromInput = page.locator('input[type="datetime-local"]').first();
    const toInput = page.locator('input[type="datetime-local"]').nth(1);
    await expect(fromInput).toBeVisible();
    await expect(toInput).toBeVisible();

    // Set date range to a future date range (should return 0 results)
    const futureDate = "2099-01-01T00:00";
    const futureEnd = "2099-12-31T23:59";
    await fromInput.fill(futureDate);
    await fromInput.dispatchEvent("change");
    await toInput.fill(futureEnd);
    await toInput.dispatchEvent("change");

    // Click search button to apply
    await page.getByRole("button", { name: "검색" }).click();

    // Future date range should return no results
    const emptyRow = page.locator("table.data-table tbody td.empty-text");
    await expect(emptyRow).toContainText("로그가 없습니다", { timeout: 10000 });

    // Reset filters
    await page.getByRole("button", { name: "초기화" }).click();
    await expect(fromInput).toHaveValue("");
    await expect(toInput).toHaveValue("");

    // Set date range to past (should include seeding logs)
    const pastDate = "2020-01-01T00:00";
    const now = new Date();
    const nowStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}T23:59`;
    await fromInput.fill(pastDate);
    await fromInput.dispatchEvent("change");
    await toInput.fill(nowStr);
    await toInput.dispatchEvent("change");
    const loaded = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/auth/api/admin/logs" && url.searchParams.has("from") && url.searchParams.has("to") && response.ok();
    });
    await page.getByRole("button", { name: "검색" }).click();
    await loaded;

    // Should have rows (seeding creates logs) — use retrying assertion for slow data load
    const filteredRows = page.locator("table.data-table tbody tr.row-clickable");
    await expect(filteredRows.first()).toBeVisible({ timeout: 10000 });
  });

  test("text search filter matches action/target/detail", async ({ page }) => {
    const searchInput = page.locator('input[placeholder="통합 검색 (액션/대상/상세)"]');
    await expect(searchInput).toBeVisible();

    // Search for a term that should exist in seeding logs (user creation)
    await searchInput.fill("user.create");
    const filtered = page.waitForResponse(
      (response) => response.url().includes("/api/admin/logs") && response.status() === 200,
    );
    await page.getByRole("button", { name: "검색" }).click();
    await filtered;

    const rows = page.locator("table.data-table tbody tr.row-clickable");
    await expect(rows.first()).toBeVisible({ timeout: 10000 });
    const actions = rows.locator("td.col-action");
    await expect.poll(async () => {
      const texts = await actions.allTextContents();
      return texts.length > 0 && texts.every((action) => action.includes("user"));
    }).toBe(true);

    // Search for a nonexistent term
    await searchInput.fill("nonexistent_action_xyz_12345");
    const empty = page.waitForResponse(
      (response) => response.url().includes("/api/admin/logs") && response.status() === 200,
    );
    await page.getByRole("button", { name: "검색" }).click();
    await empty;

    // Nonexistent term should return no results
    const emptyRow = page.locator("table.data-table tbody td.empty-text");
    await expect(emptyRow).toContainText("로그가 없습니다", { timeout: 10000 });
  });

  test("action search filter with Enter key works", async ({ page }) => {
    const actionInput = page.locator('input[placeholder="액션 검색"]');
    await expect(actionInput).toBeVisible();

    // Type action prefix and press Enter to trigger search
    await actionInput.fill("user");
    const filtered = page.waitForResponse(
      (response) => response.url().includes("/api/admin/logs") && response.status() === 200,
    );
    await actionInput.press("Enter");
    await filtered;

    const rows = page.locator("table.data-table tbody tr.row-clickable");
    await expect(rows.first()).toBeVisible({ timeout: 10000 });
    const actions = rows.locator("td.col-action");
    await expect.poll(async () => {
      const texts = await actions.allTextContents();
      return texts.length > 0 && texts.every((action) => action.includes("user"));
    }).toBe(true);
  });
});
