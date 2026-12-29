import { test, expect } from "@playwright/test";
import { storageStatePath, waitForPageReady } from "../helpers/utils.mjs";
import { createInspectionQueue } from "../helpers/inspection-queue.mjs";
import { openQueue } from "../helpers/queue-page.mjs";
import { getAuthCookie, BASE_URL } from "../helpers/auth.mjs";

// Use "braking" type exclusively — avoids cleanup collisions with booth-management (battery)
const INSPECTION_TYPE = "braking";

async function apiSetBoothActive(type, boothNum, active) {
  return fetch(`${BASE_URL}/competition/api/v1/queue/admin/booths/${type}/${boothNum}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: getAuthCookie("operationsManager") },
    body: JSON.stringify({ active }),
  });
}

async function apiSetVisibility(type, hidden) {
  return fetch(`${BASE_URL}/competition/api/v1/queue/admin/inspection/${type}/visibility`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: getAuthCookie("operationsManager") },
    body: JSON.stringify({ hidden }),
  });
}

async function apiSetIgnore(type, field, value) {
  return fetch(`${BASE_URL}/competition/api/v1/queue/admin/inspection/${type}/ignore`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: getAuthCookie("operationsManager") },
    body: JSON.stringify({ field, value }),
  });
}

test.describe("Queue booth advanced features", () => {
  test.use({ storageState: storageStatePath("operationsManager") });

  const queue = createInspectionQueue(INSPECTION_TYPE);
  test.afterEach(() => queue.cleanup());

  test("deactivating a booth prevents entry into it", async () => {
    const deactivate = await apiSetBoothActive(INSPECTION_TYPE, 1, false);
    expect(deactivate.status).toBe(200);
    try {
      await queue.register(30);
      const rejected = await fetch(`${BASE_URL}/competition/api/v1/queue/admin/booths/${INSPECTION_TYPE}/1/enter`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: getAuthCookie("operationsOperator") },
        body: JSON.stringify({ num: 30 }),
      });
      expect(rejected.status).toBe(400);
      expect(await rejected.text()).toContain("비활성화된 부스");
    } finally {
      expect((await apiSetBoothActive(INSPECTION_TYPE, 1, true)).status).toBe(200);
    }
    await queue.enter(30);
  });

  test("cannot deactivate an occupied booth", async () => {
    // Register and enter team into booth
    await queue.register(31);
    await queue.enter(31, 1);

    // Try to deactivate booth 1 (occupied)
    const res = await apiSetBoothActive(INSPECTION_TYPE, 1, false);
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain("사용 중인 부스");
  });

  test("hidden_from_register hides inspection from registration page", async ({ page }) => {
    expect((await apiSetVisibility("noise", true)).status).toBe(200);
    try {
      // Visit register page
      await page.goto("/queue/register");
      await waitForPageReady(page);

      // Wait for inspection buttons to load
      await expect(page.locator(".inspection-btn").first()).toBeVisible({ timeout: 10000 });

      // Noise should NOT be visible in the registration buttons
      const buttonTexts = await page.locator(".inspection-btn").allTextContents();
      expect(buttonTexts.some((t) => t.includes("소음"))).toBe(false);

      // But noise should still appear in admin panel tabs
      await page.goto("/queue/admin");
      await waitForPageReady(page);
      const tabs = page.locator(".tab");
      await expect(tabs.first()).toBeVisible({ timeout: 10000 });
      const tabTexts = await tabs.allTextContents();
      expect(tabTexts.some((t) => t.includes("소음"))).toBe(true);
    } finally {
      expect((await apiSetVisibility("noise", false)).status).toBe(200);
    }
  });

  test("multi-booth concurrent operation with 2 booths", async ({ page }) => {
    await queue.ensureBooths(2);
    await queue.register(30);
    await queue.register(31);
    await queue.enter(30, 1);
    await queue.enter(31, 2);
    await openQueue(page, { type: INSPECTION_TYPE, name: "제동" });
    await expect(page.locator(".booth-team-num", { hasText: /^30$/ })).toBeVisible();
    await expect(page.locator(".booth-team-num", { hasText: /^31$/ })).toBeVisible();
    await queue.exit(1);
    await queue.exit(2);
  });

  test("re-inspection teams sort after first-time entries", async () => {
    const original = await fetch(`${BASE_URL}/competition/api/v1/queue/admin/all`, {
      headers: { Cookie: getAuthCookie("operationsOperator") },
    });
    expect(original.status).toBe(200);
    const settings = (await original.json()).find(row => row.type === INSPECTION_TYPE);
    try {
      expect((await apiSetIgnore(INSPECTION_TYPE, "ignore_reinspection", false)).status).toBe(200);
      expect((await apiSetIgnore(INSPECTION_TYPE, "ignore_priority", true)).status).toBe(200);
      await queue.register(30);
      await queue.enter(30);
      await queue.exit();
      await queue.register(30);
      // Entry 94 has never been through this booth. Preserve everyone else's history.
      await queue.register(94);
      const entries = (await queue.entries()).filter(row => [30, 94].includes(row.num));
      expect(entries.map(row => row.num)).toEqual([94, 30]);
    } finally {
      const restored = await Promise.all(["ignore_reinspection", "ignore_priority"].map(field =>
        apiSetIgnore(INSPECTION_TYPE, field, Boolean(settings[field])),
      ));
      for (const response of restored) expect(response.status).toBe(200);
    }
  });
});
