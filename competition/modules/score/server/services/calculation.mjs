import { resolveCornerWeight, cornerAnswers } from "../../lib/corner-weight.mjs";
import { calculateEnergyScores } from "../../lib/energy-score.mjs";
import { enduranceResults } from "../../lib/endurance-time.mjs";
import { enabledEvents, eventResults } from "../../lib/event-results.mjs";

export function createScoreCalculation({ logger, options, db }) {
  const { teams, traffic, inspection } = options.competitionQueries || {};
  const warnings = new Map();

  function warnThrottled(action, detail, windowMs = 60000) {
    const now = Date.now();
    const key = `${action}|${detail.year}|${detail.source ?? ""}`;
    if (now - (warnings.get(key) ?? -Infinity) < windowMs) return;
    warnings.set(key, now);
    logger.warn(null, action, detail);
  }

  // A failed read is not an empty mode list and must never broaden visibility.
  function readEvents(year) {
    try {
      return enabledEvents(traffic.eventModes());
    } catch (error) {
      warnThrottled("score.fetch_event_modes", { error: error.message, year, source: "traffic" });
      throw error;
    }
  }

  // Optional inspection detail. Keep an ambiguous category as an ordinary
  // inspection column instead of binding or hiding an unrelated field.
  function readCornerWeight(year) {
    const tree = inspection.templateTree(year);
    let mapping;
    try {
      mapping = resolveCornerWeight(tree || []);
    } catch (error) {
      warnThrottled("score.corner_weight", { error: error.message, year, source: "inspection" });
      return null;
    }
    if (!mapping) return null;
    try {
      const answers = inspection.bulkAnswers(year, Object.values(mapping.items));
      return { ...mapping, teams: cornerAnswers(mapping.items, answers || {}) };
    } catch (error) {
      warnThrottled("score.fetch_bulk_answers", { error: error.message, year, source: "inspection" });
      return { ...mapping, teams: {} };
    }
  }

  function readSettings(year) {
    const penalties = {};
    const settings = {};
    for (const { event_type, ...rates } of db.prepare(
      "SELECT event_type, cone_penalty, oc_penalty, start_delay FROM score_penalty WHERE year = ?",
    ).all(year)) {
      penalties[event_type] = rates;
    }
    for (const { event_type, setting_key, value } of db.prepare(
      "SELECT event_type, setting_key, value FROM score_setting WHERE year = ?",
    ).all(year)) {
      (settings[event_type] ??= {})[setting_key] = value;
    }
    return { penalties, settings };
  }

  function readManualScores(year, entries) {
    const manualScores = {};
    for (const row of db.prepare(
      "SELECT team_num, score_type, value FROM score_manual WHERE year = ? AND score_type <> 'energy'",
    ).all(year)) {
      if (Object.hasOwn(entries, row.team_num)) {
        (manualScores[row.team_num] ??= {})[row.score_type] = row.value;
      }
    }
    return manualScores;
  }

  async function computeScore(year) {
    if (!teams?.moduleEntries || !inspection?.summary || !inspection?.templateTree ||
        !inspection?.bulkAnswers || !traffic?.eventModes || !traffic?.yearRecordGroups) {
      throw new Error("Competition in-process query ports are required");
    }
    const types = readEvents(year);
    // moduleEntries returns only active teams in this year. Use the same
    // snapshot for every event instead of repeating a DB lookup per team.
    const entries = teams.moduleEntries(year);
    const summary = inspection.summary(year);
    const cornerWeight = readCornerWeight(year);
    const { penalties, settings } = readSettings(year);
    const events = eventResults(types, traffic.yearRecordGroups(year), entries, penalties);
    const rows = db.prepare("SELECT * FROM score_endurance WHERE year = ?").all(year)
      .filter(row => Object.hasOwn(entries, row.team_num));
    const endurancePenalty = penalties["내구"] || {};
    const enduranceRecords = enduranceResults(rows, endurancePenalty);
    events.push({ type: "내구", records: enduranceRecords });
    const manualScores = readManualScores(year, entries);
    const energy = calculateEnergyScores({
      rows, entries, enduranceRecords, endurancePenalty, settings: settings["에너지"] || {},
    });
    return {
      entries, inspection: { ...summary, cornerWeight }, events, manualScores, penalties, settings, energy,
    };
  }

  return { warnThrottled, computeScore };
}
