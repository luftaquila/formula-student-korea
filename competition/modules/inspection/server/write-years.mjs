import { parseCompetitionYear } from "../../../../shared/common/competition-year.mjs";

export function inspectionWriteYears(write) {
  const template = write.stored("sheet_template");
  const copy = write.from("template.copy", req => {
    parseCompetitionYear(req.body?.from_year, { defaultCurrent: false, write: true });
    return parseCompetitionYear(req.body?.to_year, { defaultCurrent: false, write: true });
  });
  const reorder = write.fromMany("template.reorder", (req, db) => {
    if (!Array.isArray(req.body?.items)) return [];
    const lookup = db.prepare("SELECT year FROM sheet_template WHERE id = ?");
    return [...new Set(req.body.items.map(item => lookup.get(Number(item?.id))?.year))];
  });
  return { ...write, template, copy, reorder };
}
