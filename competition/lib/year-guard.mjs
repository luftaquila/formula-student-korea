import { currentCompetitionYear } from "../../shared/common/competition-year.mjs";
import { assertIdentifier } from "../../shared/server/db-setup.mjs";

// Register this middleware on the actual Express route. Parameters have already
// been decoded by Express, and retired routes fall through without a lookup.
export function createWriteYears({ db, logger, check }) {
  function fromMany(source, resolve) {
    function checkWriteYear(req, res, next) {
      // Standalone module fixtures do not select a deployment's write window.
      if (!check) return next();
      try {
        for (const value of resolve(req, db)) {
          // Missing IDs and required fields are handled by the domain handler.
          if (value !== undefined) check(value);
        }
      } catch (error) {
        const status = Number(error?.status) || 500;
        logger.warn(req, "competition_year.write_rejected", {
          source, error: error?.message || String(error), code: error?.code,
          year: error?.year, method: req.method, path: req.path,
        }, error?.year == null ? req.path : String(error.year));
        return res.status(status).json({
          code: status >= 500 ? "MUTATION_GUARD_FAILED" : error.code || "INVALID_YEAR",
          message: status >= 500 ? "대회 연도 쓰기 조건을 확인할 수 없습니다." : error.message,
          ...(error?.year == null ? {} : { year: error.year }),
        });
      }
      return next();
    }
    checkWriteYear.writeYear = Object.freeze({ source, check });
    return checkWriteYear;
  }

  function from(source, resolve) {
    // Only a multi-row operation may supply several years. An array sent as
    // body.year or a repeated query parameter is one invalid year.
    return fromMany(source, (req, db) => [resolve(req, db)]);
  }

  function stored(table) {
    assertIdentifier(table);
    return from(table, req => db.prepare(`SELECT year FROM ${table} WHERE id = ?`).get(Number(req.params.id))?.year);
  }

  return {
    from, fromMany, stored,
    current: from("current", () => currentCompetitionYear()),
    body: from("body.year", req => req.body?.year),
    query: from("query.year", req => req.query.year === undefined ? currentCompetitionYear() : req.query.year),
    parameter: from("params.year", req => req.params.year),
  };
}
