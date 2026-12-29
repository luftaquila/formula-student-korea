import { test, expect } from "@playwright/test";
import { storageStatePath } from "../helpers/utils.mjs";

const PREFIX = `ical-${Date.now()}-`;
let adminCtx;
const created = [];
const pubTitle = `${PREFIX}public`;
const officialTitle = `${PREFIX}official`;

test.beforeAll(async ({ browser }) => {
  adminCtx = await browser.newContext({ storageState: storageStatePath("admin") });
  for (const [title, role] of [[pubTitle, "public"], [officialTitle, "official"]]) {
    const res = await adminCtx.request.post("/calendar/api/events", {
      data: { title, start: "2099-01-01", end: "2099-01-01", allDay: true, role },
    });
    expect(res.status()).toBe(201);
    created.push((await res.json()).id);
  }
});

test.afterAll(async () => {
  for (const id of created) await adminCtx.request.delete(`/calendar/api/events/${id}`);
  await adminCtx.close();
});

test("a signed calendar feed exposes only events for the subscribed audience", async ({ browser, request }) => {
  const student = await browser.newContext({ storageState: storageStatePath("student") });
  try {
    for (const [context, role] of [[student, "student"], [adminCtx, "official"]]) {
      const subscription = await context.request.get("/calendar/api/events/subscribe");
      expect(subscription.status()).toBe(200);
      const sub = await subscription.json();
      expect(sub.role).toBe(role);
      const feed = await request.get(sub.path);
      expect(feed.status()).toBe(200);
      expect(feed.headers()["content-type"]).toContain("text/calendar");
      const body = await feed.text();
      expect(body).toContain("BEGIN:VCALENDAR");
      expect(body).toContain(pubTitle);
      expect(body.includes(officialTitle)).toBe(role === "official");
    }
  } finally {
    await student.close();
  }
});
