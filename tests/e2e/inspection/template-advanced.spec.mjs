import { json } from "node:stream/consumers";
import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import { storageStatePath } from "../helpers/utils.mjs";

const YEAR = currentCompetitionYear();

test.describe("Inspection template JSON export", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("exports the template hierarchy, field keys, rule references and PDF visibility", async ({ page }) => {
    const templateRes = await page.request.get(`/competition/api/v1/inspection/sheet/template?year=${YEAR}`);
    expect(templateRes.status()).toBe(200);
    const template = await templateRes.json();
    const electricCategory = template.find(category => category.name === "전기 검차");
    expect(electricCategory?.id).toBeTruthy();

    try {
      const update = await page.request.put(`/competition/api/v1/inspection/sheet/template/${electricCategory.id}`, {
        data: { pdf_include: false },
      });
      expect(update.status()).toBe(200);

      await page.goto("/inspection/template");
      await expect(page.locator(".tabs .tab").filter({ hasText: "전기 검차" })).toBeVisible();
      const downloadPromise = page.waitForEvent("download");
      await page.getByRole("button", { name: "JSON 내보내기" }).click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe("inspection-template-" + YEAR + ".json");
      const parsed = await json(await download.createReadStream());
      if (!Array.isArray(parsed)) throw new Error("Expected an array of inspection categories");
      const electric = parsed.find(category => category.name === "전기 검차");
      expect(electric.pdf_include).toBe(0);
      expect(parsed.find(category => category.name === "샤시 검차").pdf_include).toBe(1);
      const battery = electric.subcategories.find(sub => sub.name === "배터리");
      const pack = battery.groups.find(group => group.name === "배터리 팩");
      expect(pack.items).toHaveLength(4);
      expect(pack.items[0].field_key).toBeTruthy();
      expect(pack.items[0].rule_refs).toEqual({ status: "needs_review", references: [] });
    } finally {
      const restore = await page.request.put(`/competition/api/v1/inspection/sheet/template/${electricCategory.id}`, {
        data: { pdf_include: Boolean(electricCategory.pdf_include) },
      });
      expect(restore.status()).toBe(200);
    }
  });
});
