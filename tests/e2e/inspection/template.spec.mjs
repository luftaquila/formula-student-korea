import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import { storageStatePath } from "../helpers/utils.mjs";

const YEAR = currentCompetitionYear();
const NEXT_YEAR = YEAR + 1;

function templatePayload(year, name, id) {
  return [{
    id,
    year,
    level: "category",
    name,
    sort_order: 0,
    pdf_include: 1,
    excluded_types: [],
    subcategories: [],
  }];
}

test.describe("Inspection template management", () => {
  test.use({ storageState: storageStatePath("admin") });

  test.beforeEach(async ({ page }) => {
    await page.goto("/inspection/template");
  });

  test("renders template tree with seeded categories", async ({ page }) => {
    // Verify the two seeded category tabs are visible
    const tabs = page.locator(".tabs .tab:not(.tab-add)");
    await expect(tabs).toHaveCount(2);

    // Verify category names (Roman numeral prefix + name)
    await expect(tabs.nth(0)).toContainText("전기 검차");
    await expect(tabs.nth(1)).toContainText("샤시 검차");

    // First tab is active by default; verify subcategory content renders
    const panel = page.locator(".category-panel");
    await expect(panel).toBeVisible();

    // Names are in input fields (v-model), not plain text — use toHaveValue
    await expect(panel.locator(".sub-name").first()).toHaveValue("배터리");
    await expect(panel.locator(".grp-name").first()).toHaveValue("배터리 팩");
  });

  test("switches between category tabs", async ({ page }) => {
    const tabs = page.locator(".tabs .tab:not(.tab-add)");

    // Click second tab (샤시 검차)
    await tabs.nth(1).click();

    const panel = page.locator(".category-panel");
    await expect(panel.locator(".sub-name").first()).toHaveValue("프레임");
    await expect(panel.locator(".grp-name").first()).toHaveValue("롤바");
  });

  test("discards a delayed template response from an older year selection", async ({ page }) => {
    let releaseNextResponse;
    let markNextRequestStarted;
    const nextResponseGate = new Promise((resolve) => {
      releaseNextResponse = resolve;
    });
    const nextRequestStarted = new Promise((resolve) => {
      markNextRequestStarted = resolve;
    });

    await page.route("**/competition/api/v1/meta", async (route) => {
      const response = await route.fetch();
      const meta = await response.json();
      await route.fulfill({
        response,
        json: {
          ...meta,
          years: [...new Set([...meta.years, NEXT_YEAR])].sort((a, b) => b - a),
        },
      });
    });
    await page.route("**/competition/api/v1/inspection/sheet/template?year=*", async (route) => {
      const requestedYear = Number(new URL(route.request().url()).searchParams.get("year"));
      if (requestedYear === NEXT_YEAR) {
        markNextRequestStarted();
        await nextResponseGate;
        await route.fulfill({
          json: templatePayload(NEXT_YEAR, "Delayed next-year template", 92001),
        });
        return;
      }
      await route.fulfill({
        json: templatePayload(YEAR, "Latest current-year template", 92002),
      });
    });

    await page.reload();
    const yearSelect = page.locator(".filter-bar select.filter-input").first();
    const categoryName = page.locator(".category-header .cat-name");
    await expect(categoryName).toHaveValue("Latest current-year template");

    await yearSelect.selectOption(String(NEXT_YEAR));
    await nextRequestStarted;
    await expect(page.getByRole("button", { name: "JSON 가져오기" })).toBeDisabled();

    await yearSelect.selectOption(String(YEAR));
    await expect(categoryName).toHaveValue("Latest current-year template");
    const delayedResponse = page.waitForResponse((response) =>
      response.url().includes(`/inspection/sheet/template?year=${NEXT_YEAR}`),
    );
    releaseNextResponse();
    await delayedResponse;
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));

    await expect(yearSelect).toHaveValue(String(YEAR));
    await expect(categoryName).toHaveValue("Latest current-year template");
    await expect(page.getByRole("button", { name: "JSON 가져오기" })).toBeEnabled();
  });

  test("adds and deletes a new category", async ({ page }) => {
    const tabs = page.locator(".tabs .tab:not(.tab-add)");
    await expect(tabs.first()).toBeVisible();
    const countBefore = await tabs.count();

    // Click the "+" button to add a category
    await page.locator(".tab-add").click();

    // Verify a new tab appeared
    await expect(tabs).toHaveCount(countBefore + 1);

    // The new tab should be active and contain the default name
    const newTab = tabs.nth(countBefore);
    await expect(newTab).toContainText("새 카테고리");
    await expect(newTab).toHaveClass(/active/);

    // The panel should show the new category's name input
    const nameInput = page.locator(".category-header .cat-name");
    await expect(nameInput).toHaveValue("새 카테고리");

    // Clean up: delete the new category
    page.on("dialog", (dialog) => dialog.accept());
    await page.locator(".category-header .btn-danger").click();
    await expect(page.locator(".tabs .tab:not(.tab-add)")).toHaveCount(countBefore);
  });

  test("adds a subcategory under a category", async ({ page }) => {
    // Click the "+ 소분류" button in the category body
    const addSubBtn = page.locator(".category-body > .add-child-btn").filter({ hasText: "소분류" });
    const subInputs = page.locator(".category-panel .sub-name");
    await expect(subInputs.first()).toBeVisible();
    const originalCount = await subInputs.count();
    await addSubBtn.click();

    // Verify the new subcategory appeared
    const lastSubInput = subInputs.last();
    await expect(lastSubInput).toHaveValue("새 소분류");

    // Clean up: delete the new subcategory
    page.on("dialog", (dialog) => dialog.accept());
    const newSubSection = page.locator(".subcategory-section").last();
    await newSubSection.locator(".sub-row .btn-danger").click();
    await expect(subInputs).toHaveCount(originalCount);
  });

  test("edits a node name inline", async ({ page }) => {
    const suffix = `${Date.now()}`;
    const originalName = `E2E edit ${suffix}`;
    const updatedName = `E2E edited ${suffix}`;
    const create = await page.request.post("/competition/api/v1/inspection/sheet/template", {
      data: { year: YEAR, level: "category", name: originalName, sort_order: 999 },
    });
    expect(create.status()).toBe(200);
    const { id } = await create.json();

    try {
      await page.reload();
      await page.locator(".tabs .tab").filter({ hasText: originalName }).click();

      const nameInput = page.locator(".category-header .cat-name");
      await expect(nameInput).toHaveValue(originalName);
      const savePromise = page.waitForResponse(
        (response) => response.url().endsWith(`/competition/api/v1/inspection/sheet/template/${id}`) && response.request().method() === "PUT",
      );
      await nameInput.fill(updatedName);
      await nameInput.blur();
      expect((await savePromise).status()).toBe(200);

      await page.reload();
      await page.locator(".tabs .tab").filter({ hasText: updatedName }).click();
      await expect(page.locator(".category-header .cat-name")).toHaveValue(updatedName);
    } finally {
      const cleanup = await page.request.delete(`/competition/api/v1/inspection/sheet/template/${id}`);
      expect(cleanup.status()).toBe(200);
    }
  });

  test("opens print page with template data", async ({ page }) => {
    // The print page fetches the template on mount and only renders data once
    // it resolves. Use a generous auto-retry timeout instead of the default 5s
    // so a slow template fetch on CI doesn't flake the assertion.
    await page.goto(`/inspection/template/print?year=${YEAR}`);

    // Verify category data is rendered
    await expect(page.locator("body")).toContainText("전기 검차", { timeout: 15000 });
    await expect(page.locator("body")).toContainText("배터리", { timeout: 15000 });
    const naHeaders = page.locator(".sheet-table > thead > tr > th").filter({ hasText: /^N\/A$/ });
    await expect(naHeaders).toHaveCount(2, { timeout: 15000 });
  });

});
