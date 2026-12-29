export function registrationWriteYears(write) {
  const team = write.from("competition_team", (req, db) =>
    db.prepare("SELECT year FROM competition_team WHERE id = ?").get(Number(req.body?.teamId))?.year);
  const transition = write.from("registration_queue", (req, db) => db.prepare(`
    SELECT t.year FROM registration_queue q JOIN competition_team t ON t.id = q.team_id
    WHERE q.id = ?
  `).get(Number(req.params.id))?.year);
  return { ...write, team, transition };
}
