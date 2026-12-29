import { fetchInternalUsers } from "../../../shared/server/auth-client.mjs";

export function registerRecipientsRoutes({ app, fetchFn, logger }) {
  /* ============================================
   Recipients (proxy to auth service)
   ============================================ */
  app.get("/api/recipients", async (req, res) => {
    try {
      const users = await fetchInternalUsers(fetchFn);
      const list = users.map(({ email, name, role, realname, active }) => ({
        email,
        name,
        role,
        realname,
        active,
      }));
      res.json(list);
    } catch (e) {
      logger.warn(req, "recipients.fetch", { error: e.message });
      res.status(500).send("수신자 목록을 가져올 수 없습니다.");
    }
  });
}
