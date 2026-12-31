import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import {
  advanceTestClock,
  expectNotification,
  expectNotificationAfter,
  forceSSEReconnect,
  installSSEEventProbe,
  installTestClock,
  setCustomEventName,
  storageStatePath,
  waitForPageReady,
} from "../helpers/utils.mjs";

const YEAR = currentCompetitionYear();

// 오토크로스는 가속과 동일한 출발 센서(1) → 도착 센서(2) 측정 방식(StartFinishView 공용).
test.describe("Autocross manual mode measurement", () => {
  test.use({ storageState: storageStatePath("admin") });

  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: storageStatePath("admin") });
    const page = await context.newPage();
    for (const name of ["E2E-Autocross", "E2E-Autocross-DNF", "E2E-Autocross-Reset"]) {
      await page.request.delete(`/competition/api/v1/traffic/records/FSK ${YEAR} ${name}`);
    }
    await context.close();
  });

  test.beforeEach(async ({ page }) => {
    await installTestClock(page);
    await installSSEEventProbe(page, ["init"]);
    await page.goto("/traffic/autocross");
    await waitForPageReady(page);
  });

  test("measures a record and increments the latest penalty after reconnecting", async ({ page }) => {
    const manualToggle = page.getByTestId("manual-mode-toggle");
    await expect(manualToggle).toBeVisible();
    await manualToggle.click();
    await expect(manualToggle).toContainText("매뉴얼 모드 ON");

    await setCustomEventName(page, "E2E-Autocross");
    await page.getByTestId("event-team").selectOption("1");

    await page.locator("button.btn-success", { hasText: "녹색등" }).click();

    // 출발/도착 두 센서 버튼 모두 표시(2센서 경기).
    const sensor1 = page.getByTestId("manual-sensor-1");
    const sensor2 = page.getByTestId("manual-sensor-2");
    await expect(sensor1).toBeVisible();
    await expect(sensor2).toBeVisible();

    await sensor1.click(); // 출발
    await advanceTestClock(page, 500);
    await sensor2.click(); // 도착 → 기록

    const savedSection = page.locator(".saved-section");
    await expect(savedSection).toBeVisible({ timeout: 5000 });
    await expect(savedSection).toContainText("측정 기록");

    await expectNotification(page, "success", "기록 저장");

    const url = `/competition/api/v1/traffic/records/FSK ${YEAR} E2E-Autocross`;
    const [record] = await (await page.request.get(url)).json();
    await forceSSEReconnect(page);
    const edit = await page.request.patch(`${url}/${record.rowid}`, { data: { field: "cones", value: "2" } });
    expect(edit.ok()).toBe(true);
    await advanceTestClock(page, 2000);
    await expect(page.getByTestId("quick-cones")).toHaveValue("2");
    const save = page.waitForResponse((res) => res.request().method() === "PATCH" && res.ok());
    await page.getByTestId("quick-cones-plus").click();
    await save;
    const [updated] = await (await page.request.get(url)).json();
    expect(updated.cones).toBe(3);

    await page.getByRole("button", { name: "적색등" }).click();
    await page.locator('.nav-tabs a[href$="/record"]').click();
    await page.locator(".file-toolbar .form-select").selectOption(`FSK ${YEAR} E2E-Autocross`);
    const cones = page.locator(".data-table .penalty-text").first();
    await expect(cones).toHaveText("3");

    let reads = 0;
    page.on("request", (request) => {
      if (request.method() === "GET" && decodeURIComponent(new URL(request.url()).pathname) === url) reads++;
    });
    await forceSSEReconnect(page);
    const correction = await page.request.patch(`${url}/${record.rowid}`, { data: { field: "cones", value: "1" } });
    expect(correction.ok()).toBe(true);
    await advanceTestClock(page, 2000);
    await expect(cones).toHaveText("1");
    expect(reads).toBe(1);
    await page.locator('.nav-tabs a[href$="/autocross"]').click();
    await expect(page.getByTestId("quick-cones")).toHaveValue("1");
  });

  test("records DNF when DNF button is clicked", async ({ page }) => {
    await page.getByTestId("manual-mode-toggle").click();
    await setCustomEventName(page, "E2E-Autocross-DNF");
    await page.getByTestId("event-team").selectOption("2");

    const dnfBtn = page.locator('.event-status-panel [data-status="DNF"]');
    await expect(dnfBtn).toBeEnabled();
    await dnfBtn.click();

    await expectNotification(page, "success", "DNF 판정을 저장했습니다.");
  });

  test("resets and re-measures after reset", async ({ page }) => {
    await page.getByTestId("manual-mode-toggle").click();
    await setCustomEventName(page, "E2E-Autocross-Reset");
    await page.getByTestId("event-team").selectOption("3");

    await page.locator("button.btn-success", { hasText: "녹색등" }).click();
    const sensor1 = page.getByTestId("manual-sensor-1");
    const sensor2 = page.getByTestId("manual-sensor-2");
    await sensor1.click();
    await advanceTestClock(page, 500);
    await sensor2.click();

    await expect(page.locator(".saved-section")).toBeVisible({ timeout: 5000 });
    const resetBtn = page.locator("button.btn-warning.btn-block", { hasText: "초기화" });
    await resetBtn.click();

    await expect(page.locator(".saved-section")).not.toBeVisible();

    await page.locator("button.btn-success", { hasText: "녹색등" }).click();
    await expect(sensor1).toBeVisible();
    await sensor1.click();
    await advanceTestClock(page, 500);
    await expectNotificationAfter(page, "success", "기록 저장", () => sensor2.click());

    await expect(page.locator(".saved-section")).toBeVisible({ timeout: 5000 });
  });
});
