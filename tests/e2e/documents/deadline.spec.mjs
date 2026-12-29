import { test, expect } from "@playwright/test";
import { storageStatePath } from "../helpers/utils.mjs";
import { createDocumentSession, deleteDocumentSession, submitDocument } from "../helpers/documents.mjs";

test.use({ storageState: storageStatePath("student") });

test("a submission during the late window appears as late to the student", async ({ page, browser }) => {
  const manager = await browser.newContext({ storageState: storageStatePath("operationsManager") });
  const name = "E2E 지각제출 테스트";
  const day = 24 * 60 * 60 * 1000;
  let id;
  try {
    id = await createDocumentSession(manager.request, name, {
      startAt: new Date(Date.now() - 2 * day).toISOString(),
      endAt: new Date(Date.now() - day).toISOString(),
    });
    await submitDocument(page.request, id, "late-test.pdf");
    await page.goto("/documents");
    await page.locator(".session-card").filter({ hasText: name }).click();
    await expect(page.locator(".badge").filter({ hasText: /^지각 제출$/ })).toBeVisible();
  } finally {
    try {
      await deleteDocumentSession(manager.request, id);
    } finally {
      await manager.close();
    }
  }
});
