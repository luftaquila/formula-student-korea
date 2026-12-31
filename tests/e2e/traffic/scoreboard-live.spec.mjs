import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import {
  forceSSEReconnect,
  installSSEEventProbe,
  sseEventCount,
  storageStatePath,
  waitForPageReady,
} from "../helpers/utils.mjs";
import { trafficEntry } from "../helpers/traffic.mjs";

const YEAR = currentCompetitionYear();
const EVENT_NAME = "E2E-SB-Live";
const TABLE_NAME = `FSK ${YEAR} ${EVENT_NAME}`;

async function addRecord(page, num, result, time = new Date()) {
  const response = await page.request.post("/competition/api/v1/traffic/records", {
    data: {
      name: EVENT_NAME,
      data: {
        time: time.toISOString(),
        type: "가속",
        entry: await trafficEntry(num),
        result,
      },
    },
  });
  expect(response.status()).toBe(201);
  return (await response.json()).record;
}

test.describe("Traffic scoreboard live updates", () => {
  test.use({ storageState: storageStatePath("admin") });

  test.beforeEach(async ({ page }) => {
    await addRecord(page, 1, 5000, new Date(Date.now() - 60_000));
  });

  test.afterEach(async ({ page }) => {
    await page.request.delete(`/competition/api/v1/traffic/records/${TABLE_NAME}`);
  });

  test("new record appears on scoreboard via SSE", async ({ page }) => {
    await page.goto("/traffic/scoreboard");
    await waitForPageReady(page);

    // Select the record file
    const fileSelect = page.locator(".form-select").first();
    await fileSelect.selectOption(TABLE_NAME);

    // Wait for scoreboard to render with initial record
    const scoreboard = page.locator(".scoreboard");
    await expect(scoreboard).toBeVisible({ timeout: 5000 });
    await expect(scoreboard).toContainText("서울대학교");

    const effectsStarted = page.waitForFunction(() => {
      const current = document.querySelector('[data-testid="current-record-가속"]');
      const best = document.querySelector('[data-testid="best-record-가속"]');
      const currentAnimation = current?.getAnimations().find((animation) => animation.playState === "running");
      const bestAnimation = best?.getAnimations().find((animation) => animation.playState === "running");
      if (!currentAnimation || !bestAnimation) return false;
      return currentAnimation.effect.getTiming().duration === bestAnimation.effect.getTiming().duration
        && currentAnimation.playbackRate === bestAnimation.playbackRate
        && Math.abs(currentAnimation.startTime - bestAnimation.startTime) < 2;
    });

    await addRecord(page, 2, 4000);

    // Verify new record appears on scoreboard via SSE
    await effectsStarted;
    await expect(scoreboard).toContainText("한양대학교", { timeout: 10000 });
  });

  test("scoreboard toggle hides record from scoreboard", async ({ page }) => {
    const entry2Record = await addRecord(page, 2, 4000);
    await page.goto("/traffic/scoreboard");
    await waitForPageReady(page);

    // Select the record file
    const fileSelect = page.locator(".form-select").first();
    await fileSelect.selectOption(TABLE_NAME);

    // Wait for scoreboard
    const scoreboard = page.locator(".scoreboard");
    await expect(scoreboard).toBeVisible({ timeout: 5000 });

    // Verify 한양대학교 (entry 2, result 4000) is shown as best record
    await expect(scoreboard).toContainText("한양대학교");

    // Toggle scoreboard off for entry 2's record
    await page.request.patch(`/competition/api/v1/traffic/records/${TABLE_NAME}/${entry2Record.rowid}`, {
      data: { field: "scoreboard", value: 0 },
    });

    // Verify entry 2's record disappears from scoreboard (SSE update)
    await expect(async () => {
      const scoreboardText = await scoreboard.textContent();
      expect(scoreboardText).not.toContain("한양대학교");
    }).toPass({ timeout: 10000 });

    // Restore: toggle scoreboard back on
    await page.request.patch(`/competition/api/v1/traffic/records/${TABLE_NAME}/${entry2Record.rowid}`, {
      data: { field: "scoreboard", value: 1 },
    });

    // Verify it reappears
    await expect(scoreboard).toContainText("한양대학교", { timeout: 10000 });
  });

  test("classifying a visible record keeps it on scoreboard and shows the status", async ({ page }) => {
    const entry2Record = await addRecord(page, 2, 4000);
    await page.goto("/traffic/scoreboard");
    await waitForPageReady(page);

    const fileSelect = page.locator(".form-select").first();
    await fileSelect.selectOption(TABLE_NAME);

    const scoreboard = page.locator(".scoreboard");
    await expect(scoreboard).toBeVisible({ timeout: 5000 });
    await expect(scoreboard).toContainText("한양대학교");

    // Classification does not alter independent scoreboard visibility.
    await page.request.patch(`/competition/api/v1/traffic/records/${TABLE_NAME}/${entry2Record.rowid}`, {
      data: { field: "status", value: "DSQ" },
    });

    // The team stays visible and its current record is rendered as DSQ.
    await expect(async () => {
      const text = await scoreboard.textContent();
      expect(text).toContain("한양대학교");
      expect(text).toContain("DSQ");
    }).toPass({ timeout: 10000 });

    // Restore the timed row to normal.
    await page.request.patch(`/competition/api/v1/traffic/records/${TABLE_NAME}/${entry2Record.rowid}`, {
      data: { field: "status", value: null },
    });

    // Verify it reappears
    await expect(scoreboard).toContainText("한양대학교", { timeout: 10000 });
  });

  test("refreshes the selected records after SSE reconnects", async ({ page }) => {
    await installSSEEventProbe(page, ["init"]);
    await page.goto("/traffic/scoreboard");
    await waitForPageReady(page);
    await page.locator(".form-select").first().selectOption(TABLE_NAME);

    const current = page.getByTestId("current-record-가속");
    await expect(current).toContainText("5.000", { timeout: 5000 });

    const initCountBeforeReconnect = await sseEventCount(page, "init");
    await forceSSEReconnect(page);
    await addRecord(page, 1, 3500);

    await expect.poll(() => sseEventCount(page, "init"), { timeout: 8000 })
      .toBeGreaterThan(initCountBeforeReconnect);
    await expect(current).toContainText("3.500", { timeout: 15000 });
  });
});
