import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createApiClient, serviceUrls } from "../../shared/browser/api-base.js";

test("HTTP and event endpoints share the deployed base and the Competition proxy", () => {
  for (const prod of [true, false]) {
    const competition = serviceUrls("/competition/api/v1/score", prod);
    assert.equal(competition.url("/api/score/events"), "/competition/api/v1/score/score/events");
    assert.equal(serviceUrls("/competition/api/v1", prod).url("/teams"), "/competition/api/v1/teams");
    assert.equal(serviceUrls("/calendar", prod).url("/api/events"), (prod ? "/calendar" : "") + "/api/events");
  }
});

let originalFetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("surfaces a structured API message while preserving its reason payload", async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 409,
    text: async () => JSON.stringify({
      message: "최신 미션을 다시 불러오세요.",
      reason: "occurrence_revision_mismatch",
    }),
  });
  const client = createApiClient("/api");
  await assert.rejects(client.request("/api/missions/1/remaining"), (error) => {
    assert.equal(error.message, "최신 미션을 다시 불러오세요.");
    assert.equal(error.status, 409);
    assert.equal(error.data.reason, "occurrence_revision_mismatch");
    return true;
  });
});

test("keeps plain-text API errors readable", async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 400,
    text: async () => "잘못된 요청입니다.",
  });
  const client = createApiClient("/api");
  await assert.rejects(client.request("/api/example"), /잘못된 요청입니다/);
});
