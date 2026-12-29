import { test, expect } from "@playwright/test";
import { TEST_USERS } from "../helpers/auth.mjs";
import { storageStatePath } from "../helpers/utils.mjs";

test("GET /auth/api/session returns 401 without a cookie", async ({ request }) => {
  expect((await request.get("/auth/api/session")).status()).toBe(401);
});

test("GET /auth/api/session works for each access profile", async ({ browser }) => {
  for (const [profile, expectedUser] of Object.entries(TEST_USERS)) {
    const context = await browser.newContext({ storageState: storageStatePath(profile) });
    try {
      const response = await context.request.get("/auth/api/session");
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({
        name: expect.any(String),
        role: expectedUser.role,
        permissions: expectedUser.permissions,
      });
    } finally {
      await context.close();
    }
  }
});

test("POST /auth/api/logout clears session cookies", async ({ browser }) => {
  const context = await browser.newContext({ storageState: storageStatePath("admin") });
  try {
    const { request } = context;
    expect((await request.get("/auth/api/session")).status()).toBe(200);
    expect((await request.post("/auth/api/logout")).status()).toBe(200);
    expect((await request.get("/auth/api/session")).status()).toBe(401);
  } finally {
    await context.close();
  }
});
