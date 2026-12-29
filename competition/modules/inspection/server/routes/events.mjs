import { protectedStream } from "../../../../../shared/server/sse.mjs";

export function registerEventsRoutes({ app, logger, sseHandler }) {
  app.get("/api/sheet/events", sseHandler(null, protectedStream(app, logger, "inspection.operate")));
}
