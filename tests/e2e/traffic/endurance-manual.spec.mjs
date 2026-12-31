import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import { advanceTestClock, installTestClock, storageStatePath, waitForPageReady, setCustomEventName } from "../helpers/utils.mjs";

const YEAR = currentCompetitionYear();
const EVENT = "E2E-Endurance-Quick-Edit";
const RECORDS = `/competition/api/v1/traffic/records/FSK ${YEAR} ${EVENT}`;

test.describe("Endurance manual mode post-processing", () => {
  test.use({ storageState: storageStatePath("admin") });

  test.afterEach(async ({ page }) => {
    await page.request.delete(RECORDS);
  });

  test.beforeEach(async ({ page }) => {
    await installTestClock(page);
    await page.goto("/traffic/endurance");
    await waitForPageReady(page);

    await page.getByTestId("manual-mode-toggle").click();
    await setCustomEventName(page, EVENT);
    await page.getByTestId("event-team").selectOption("1");
    await page.locator("button.btn-success", { hasText: "녹색등" }).click();
    await expect(page.getByTestId("record-quick-edit")).not.toBeVisible();

    const sensor = page.getByTestId("manual-sensor-1");
    await sensor.click(); // 출발선 t0
    await expect(page.getByTestId("record-quick-edit")).not.toBeVisible();
  });

  async function completeLap(page) {
    await advanceTestClock(page, 400);
    await page.getByTestId("manual-sensor-1").click();
  }

  test("shows the editor after the first saved lap and clears it on reset", async ({ page }) => {
    await completeLap(page);
    await expect(page.locator(".lap-section").getByTestId("record-quick-edit")).toBeVisible();
    await page.getByTestId("quick-oc-plus").click();
    await expect(page.getByTestId("quick-oc")).toHaveValue("1");

    await page.locator("button.btn-warning", { hasText: "초기화" }).click();
    await expect(page.getByTestId("record-quick-edit")).not.toBeVisible();
  });

  test("continues the same run when the first lap response is lost", async ({ page }) => {
    await page.route("**/competition/api/v1/traffic/records", async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      await route.abort();
    }, { times: 1 });
    const lost = page.waitForEvent("requestfailed", (request) => request.method() === "POST" && request.url().endsWith("/records"));
    await completeLap(page);
    await lost;
    const saved = page.waitForResponse((response) =>
      response.request().method() === "PATCH" && response.url().includes("/traffic/records/"));
    await completeLap(page);
    expect((await saved).ok()).toBe(true);
    await expect(page.getByTestId("record-quick-edit")).toBeVisible();
    const rows = await (await page.request.get(RECORDS)).json();
    expect(rows).toHaveLength(1);
    expect(rows[0].detail.split(" / ")).toHaveLength(2);
  });

  test("finishes saving lap details on the original row after a team change", async ({ page }) => {
    await completeLap(page);
    await expect(page.getByTestId("record-quick-edit")).toBeVisible();
    const written = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route("**/competition/api/v1/traffic/records/**", async (route) => {
      const response = await route.fetch();
      written.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    const saved = page.waitForResponse((response) =>
      response.request().method() === "PATCH" && response.url().includes("/traffic/records/"));
    await completeLap(page);
    await written.promise;
    await page.getByRole("button", { name: "적색등" }).click();
    await page.getByTestId("event-team").selectOption("2");
    release.resolve();
    expect((await saved).ok()).toBe(true);
    const rows = await (await page.request.get(RECORDS)).json();
    expect(rows).toHaveLength(1);
    expect(rows[0].num).toBe(1);
    expect(rows[0].detail.split(" / ")).toHaveLength(2);
  });
});
