import { expect } from "@playwright/test";
import { waitForPageReady } from "./utils.mjs";

export async function openQueue(page, inspection) {
  const events = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/competition/api/v1/queue/events" && response.status() === 200,
  );
  await page.goto(inspection ? "/queue/admin" : "/queue");
  await waitForPageReady(page);
  await events;
  if (!inspection) return;

  const tab = page.locator(".tab").filter({ hasText: inspection.name });
  await expect(tab).toBeVisible();
  if (!await tab.evaluate(el => el.classList.contains("active"))) {
    const refreshed = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/competition/api/v1/queue/admin/inspection/${inspection.type}`
        && response.status() === 200,
    );
    await tab.click();
    await refreshed;
  }
}

export async function openPublicEntry(page, inspection, num) {
  await openQueue(page);
  const section = page.locator(".booth-type-section").filter({
    has: page.locator(".booth-type-title", { hasText: inspection.name }),
  });
  await section.locator("summary").click();
  return section.locator(".public-entry-number", { hasText: new RegExp(`^#${num}$`) });
}
