import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { test, expect } from "@playwright/test";
import { scoreTable, storageStatePath } from "../helpers/utils.mjs";
import { trafficEntry } from "../helpers/traffic.mjs";

const YEAR = currentCompetitionYear();
const name = "E2E-Score-Calc";

test.describe("Score calculation accuracy", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("a cone penalty changes the best run in the API and live dashboard without discarding DNF", async ({ page }) => {
    const { request } = page;
    const records = "/competition/api/v1/traffic/records";
    const scores = "/competition/api/v1/score/score";
    let table;
    async function add(num, result, status) {
      const response = await request.post(records, {
        data: {
          name,
          data: { time: new Date().toISOString(), type: "가속", entry: await trafficEntry(num), result, status },
        },
      });
      expect(response.status()).toBe(201);
      const created = await response.json();
      table = records + "/" + encodeURIComponent(created.name);
      return created.record;
    }
    async function setPenalty(cone_penalty) {
      const response = await request.put(scores + "/penalty", {
        data: { year: YEAR, event_type: "가속", cone_penalty, oc_penalty: 0, start_delay: 0 },
      });
      expect(response.status()).toBe(200);
    }
    async function results() {
      const response = await request.get(scores + "?year=" + YEAR);
      expect(response.status()).toBe(200);
      return (await response.json()).events.find(event => event.type === "가속").records;
    }

    try {
      await add(1, 5000);
      const faster = await add(1, 4000);
      const patch = await request.patch(table + "/" + faster.rowid, {
        data: { field: "cones", value: 3 },
      });
      expect(patch.status()).toBe(200);
      await add(2, null, "DNF");
      await add(3, 6000);

      await setPenalty(0);
      expect((await results())[1]).toMatchObject({ result: 4000, cones: 3 });
      const connected = page.waitForResponse("**/competition/api/v1/score/score/events");
      await page.goto("/score");
      expect((await connected).status()).toBe(200);
      const row = scoreTable(page).locator("tr.team-row").filter({ hasText: "서울대학교" });
      await expect(row).toContainText("04.000");

      await setPenalty(2);
      const penalized = await results();
      expect(penalized[1].result).toBe(5000);
      expect(penalized[2]).toMatchObject({ result: null, status: "DNF" });
      expect(penalized[3].result).toBe(6000);
      await expect(row).toContainText("05.000", { timeout: 10000 });
    } finally {
      if (table) {
        const [removed] = await Promise.all([request.delete(table), setPenalty(0)]);
        expect(removed.status()).toBe(200);
      }
    }
  });
});
