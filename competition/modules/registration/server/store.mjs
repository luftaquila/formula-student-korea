import { smsPrefix } from "../../../../shared/common/sms-template.mjs";

const waiting = `
  FROM registration_queue q JOIN competition_team t ON t.id = q.team_id
  WHERE t.year = ? AND q.status = 'waiting'`;
const order = "ORDER BY q.id";
const ranked = `
  SELECT q.id, q.team_id AS teamId, t.num AS number, t.univ AS university, t.name,
         ROW_NUMBER() OVER (${order}) AS position, COUNT(*) OVER () AS waitingTotal
  ${waiting}`;

export function createRegistrationStore({ db, DEFAULT_SETTINGS, smsClient, site }) {
  function settingsForYear(year) {
    const row = db
      .prepare(
        `
      SELECT year, open, sms, notify_rank, updated_at
      FROM registration_settings WHERE year = ?
    `,
      )
      .get(year);
    return {
      year,
      open: row ? row.open === 1 : DEFAULT_SETTINGS.open,
      sms: row ? row.sms === 1 : DEFAULT_SETTINGS.sms,
      notifyRank: row ? row.notify_rank : DEFAULT_SETTINGS.notifyRank,
      smsAvailable: smsClient.isAvailable(),
      smsPrefix: smsPrefix(site.shortName, year).trimEnd(),
      updatedAt: row?.updated_at || null,
    };
  }

  function registrationRow(id) {
    return db
      .prepare(
        `
      SELECT q.id, q.team_id, q.phone, q.status, q.notified,
             q.registered_at, q.finished_at,
             t.year, t.num, t.univ, t.name, t.active
      FROM registration_queue q
      JOIN competition_team t ON t.id = q.team_id
      WHERE q.id = ?
    `,
      )
      .get(id);
  }

  function waitingList(year) {
    return db.prepare(`
      SELECT q.id, q.team_id AS teamId, t.num AS number, t.univ AS university, t.name,
             q.phone, q.registered_at AS registeredAt, q.notified,
             ROW_NUMBER() OVER (${order}) AS position
      ${waiting} ${order}
    `).all(year);
  }

  function waitingByNumber(year, number) {
    return db.prepare(`
      SELECT teamId, number, university, name, position, waitingTotal
      FROM (${ranked}) WHERE number = ?
    `).get(year, number);
  }

  function waitingPosition(year, id) {
    return db.prepare(`SELECT position, waitingTotal FROM (${ranked}) WHERE id = ?`).get(year, id);
  }

  function publicStatus(year) {
    const row = db.prepare(`SELECT COUNT(*) AS count ${waiting}`).get(year);
    return { year, open: settingsForYear(year).open, waiting: row.count };
  }

  function advanceTarget(year, rank) {
    return db
      .prepare(
        `
      SELECT q.id, q.team_id, q.phone, q.notified,
             t.year, t.num, t.univ, t.name, t.active
      ${waiting} ${order} LIMIT 1 OFFSET ?
    `,
      )
      .get(year, rank - 1);
  }

  return {
    settingsForYear, registrationRow, publicStatus, advanceTarget,
    waitingList, waitingByNumber, waitingPosition,
  };
}
