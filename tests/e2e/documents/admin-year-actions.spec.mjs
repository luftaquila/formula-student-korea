import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import { drainBrowserEvents, storageStatePath, waitForPageReady } from "../helpers/utils.mjs";
import {
  PDF_CONTENT,
  createDocumentSession,
  deleteDocumentSession,
  submitDocument,
} from "../helpers/documents.mjs";

const YEAR = currentCompetitionYear();
const PREV_YEAR = YEAR - 1;
const NEXT_YEAR = YEAR + 1;
const SESSION_NAME = "E2E 연도별 다운로드 격리 세션";
const API = "/competition/api/v1/documents";

async function exposeYears(page, extraYears) {
  await page.route("**/competition/api/v1/meta", async (route) => {
    const response = await route.fetch();
    const meta = await response.json();
    await route.fulfill({
      response,
      json: {
        ...meta,
        years: [...new Set([...meta.years, ...extraYears])].sort((a, b) => b - a),
      },
    });
  });
}

// Serve the current-year roster for the past year so its team rows render.
async function reuseCurrentEntriesFor(page, year) {
  await page.route(
    (url) => url.pathname === `${API}/admin/entries` && url.searchParams.get("year") === String(year),
    async (route) => {
      const current = new URL(route.request().url());
      current.searchParams.set("year", String(YEAR));
      const response = await route.fetch({ url: current.toString() });
      await route.fulfill({ response });
    },
  );
}

async function expectDescendingYearsWithCurrentSelected(yearSelect) {
  await expect(yearSelect).toHaveValue(String(YEAR));
  const yearOptions = await yearSelect.locator("option").evaluateAll((options) =>
    options.map((option) => Number(option.value)),
  );
  expect(yearOptions[0]).toBe(NEXT_YEAR);
  expect(yearOptions).toEqual([...yearOptions].sort((a, b) => b - a));
}

test.describe("Documents admin year-level actions", () => {
  test.describe.configure({ mode: "serial" });
  test.use({ storageState: storageStatePath("operationsManager") });

  let sessionId;

  test.beforeAll(async ({ browser }) => {
    const manager = await browser.newContext({ storageState: storageStatePath("operationsManager") });
    const student = await browser.newContext({ storageState: storageStatePath("student") });
    try {
      sessionId = await createDocumentSession(manager.request, SESSION_NAME, {
        year: YEAR,
        teams: [1],
        allowedExtensions: "pdf",
      });
      await submitDocument(student.request, sessionId, "year-archive.pdf", { buffer: PDF_CONTENT });
    } finally {
      await manager.close();
      await student.close();
    }
  });

  test.afterAll(async ({ browser }) => {
    const manager = await browser.newContext({ storageState: storageStatePath("operationsManager") });
    try {
      await deleteDocumentSession(manager.request, sessionId);
    } finally {
      await manager.close();
    }
  });

  test("lists years descending without changing the Documents default year", async ({ page }) => {
    await exposeYears(page, [NEXT_YEAR]);
    await page.goto("/documents/admin");
    await waitForPageReady(page);

    const dashboardYear = page.locator(".filter-bar select.filter-input").first();
    await expectDescendingYearsWithCurrentSelected(dashboardYear);

    await page.getByRole("link", { name: "세션 생성" }).click();
    const sessionYear = page.locator(".session-form select.form-select");
    await expect(sessionYear).toBeVisible();
    await expectDescendingYearsWithCurrentSelected(sessionYear);
  });

  test("distinguishes a failed status read from an excluded team and retries that session", async ({ page }) => {
    const status = `**${API}/admin/sessions/${sessionId}/status`;
    await page.route(status, route => route.fulfill({ status: 503 }), { times: 1 });
    await page.goto("/documents/admin");
    const table = page.locator(".main-table:not([data-table-head-copy])");
    const header = table.locator("th.col-session").filter({ hasText: SESSION_NAME });
    const index = await header.evaluate(cell => cell.cellIndex);
    const cell = table.locator("tbody tr").filter({ hasText: "서울대학교" }).first().locator("td").nth(index);
    await expect(cell).toHaveText("조회 실패");
    const loaded = page.waitForResponse(status);
    await header.getByRole("button", { name: "다시 시도" }).click();
    expect((await loaded).ok()).toBe(true);
    await expect(cell).toHaveClass(/cell-submitted/);
  });

  test("keeps assignments on the selected year across late and failed roster loads", async ({ page }) => {
    await exposeYears(page, [NEXT_YEAR]);
    const release = Promise.withResolvers();
    const current = `**${API}/admin/entries?year=${YEAR}`;
    await page.route(`**${API}/admin/sessions?*`, route => route.fulfill({ json: [] }));
    await page.route(`**${API}/admin/entries?*`, async route => {
      const year = Number(new URL(route.request().url()).searchParams.get("year"));
      if (year === YEAR) await release.promise;
      await route.fulfill({ json: { 7: { univ: "U", team: `Team ${year}` } } });
    });
    const started = page.waitForRequest(current);
    const response = page.waitForResponse(current);
    await page.goto("/documents/admin");
    const select = page.locator(".filter-bar select.filter-input").first();
    const name = page.locator(".main-table tbody .entry-name");
    try {
      await started;
      await select.selectOption(String(NEXT_YEAR));
      await expect(name).toHaveText(`U Team ${NEXT_YEAR}`);
    } finally {
      release.resolve();
    }
    await (await response).finished();
    await drainBrowserEvents(page);
    await expect(name).toHaveText(`U Team ${NEXT_YEAR}`);
    await page.route(current, route => route.fulfill({ status: 503 }), { times: 1 });
    await select.selectOption(String(YEAR));
    const retry = page.getByRole("button", { name: "다시 시도" });
    await expect(retry).toBeVisible();
    await expect(page.locator(".student-select")).toHaveCount(0);
    await retry.click();
    await expect(name).toHaveText(`U Team ${YEAR}`);
  });

  test("edits only the session year's roster and blocks saving if that roster fails", async ({ page }) => {
    await exposeYears(page, [NEXT_YEAR]);
    await page.route(`**${API}/admin/sessions/${sessionId}/status`, async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.session.year = NEXT_YEAR;
      await route.fulfill({ response, json: data });
    });
    const years = [];
    let fail = false;
    await page.route(`**${API}/admin/entries?*`, (route) => {
      const year = Number(new URL(route.request().url()).searchParams.get("year"));
      years.push(year);
      if (fail && year === NEXT_YEAR) return route.fulfill({ status: 503 });
      return route.fulfill({ json: { 1: { univ: "U", team: `Team ${year}` } } });
    });
    await page.goto(`/documents/admin/session/${sessionId}/edit`);
    const team = page.locator(".team-checkbox");
    await expect(team).toContainText(`Team ${NEXT_YEAR}`);
    await expect(team.locator("input")).toBeChecked();
    expect(years).toEqual([NEXT_YEAR]);

    fail = true;
    await page.reload();
    await expect(page.locator(".session-form button[type=submit]")).toBeDisabled();
    await expect(team).toHaveCount(0);
  });

  test("marks years outside the write window read-only", async ({ page }) => {
    await exposeYears(page, [NEXT_YEAR, PREV_YEAR]);
    await reuseCurrentEntriesFor(page, PREV_YEAR);
    await page.goto("/documents/admin");
    await waitForPageReady(page);

    const yearSelect = page.locator(".filter-bar select.filter-input").first();
    const banner = page.locator(".readonly-banner");
    const purge = page.getByRole("button", { name: "파일 정리" });
    await expect(yearSelect).toHaveValue(String(YEAR));
    await expect(page.locator(".student-select").first()).toBeVisible();
    await expect(purge).toBeVisible();
    await expect(banner).toHaveCount(0);

    await yearSelect.selectOption(String(NEXT_YEAR));
    await expect(purge).toBeVisible();
    await expect(banner).toHaveCount(0);

    await yearSelect.selectOption(String(PREV_YEAR));
    await expect(banner).toBeVisible();
    await expect(page.locator(".entry-num").first()).toBeVisible();
    await expect(page.locator(".student-select")).toHaveCount(0);
    await expect(purge).toHaveCount(0);

    await page.getByRole("link", { name: "세션 생성" }).click();
    const formYear = page.locator(".session-form select.form-select");
    const submit = page.locator(".session-form button[type=submit]");
    await expect(formYear).toHaveValue(String(YEAR));
    await expect(submit).toBeEnabled();
    await page.locator(".team-checkbox input").first().check();
    await formYear.selectOption(String(PREV_YEAR));
    await expect(banner).toBeVisible();
    await expect(submit).toBeDisabled();
    await expect(page.locator(".team-checkbox").first()).toBeVisible();
    await expect(page.locator(".team-checkbox input:checked")).toHaveCount(0);
    await formYear.selectOption(String(NEXT_YEAR));
    await expect(banner).toHaveCount(0);
    await expect(submit).toBeEnabled();
  });

  test("shows a past-year session read-only", async ({ page }) => {
    const actions = page.locator(".header-actions");
    await page.goto(`/documents/admin/session/${sessionId}`);
    await waitForPageReady(page);
    await expect(actions.getByRole("link", { name: "수정" })).toBeVisible();
    await expect(actions.getByRole("button", { name: "삭제" })).toBeVisible();
    await expect(page.locator(".readonly-banner")).toHaveCount(0);

    await page.route((url) => url.pathname === `${API}/admin/sessions/${sessionId}/status`, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      await route.fulfill({ response, json: { ...json, session: { ...json.session, year: PREV_YEAR } } });
    });
    await page.reload();
    await waitForPageReady(page);
    await expect(page.locator(".readonly-banner")).toBeVisible();
    await expect(actions.getByRole("button", { name: "다운로드" })).toBeVisible();
    await expect(actions.getByRole("link", { name: "수정" })).toHaveCount(0);
    await expect(actions.getByRole("button", { name: "삭제" })).toHaveCount(0);
  });

  test("downloads current-year files as a zip from the dashboard", async ({ page }) => {
    await page.goto("/documents/admin");
    await waitForPageReady(page);

    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "전체 다운로드" }).click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toBe(`FSK_${YEAR}_documents.zip`);
    expect(await download.failure()).toBeNull();

    const stream = await download.createReadStream();
    const firstChunk = await new Promise((resolve, reject) => {
      stream.once("data", resolve);
      stream.once("error", reject);
    });
    expect(firstChunk.subarray(0, 2).toString("latin1")).toBe("PK");
    stream.destroy();
  });

  test("purge button shows confirm dialog with correct message", async ({ page }) => {
    await page.goto("/documents/admin");
    await waitForPageReady(page);

    const dialogPromise = page.waitForEvent("dialog");
    const clickPromise = page.getByRole("button", { name: "파일 정리" }).click();
    const dialog = await dialogPromise;
    expect(dialog.message()).toContain("파일을 삭제합니다");
    expect(dialog.message()).toContain("제출 기록은 유지됩니다");
    await dialog.dismiss();
    await clickPromise;
  });
});
