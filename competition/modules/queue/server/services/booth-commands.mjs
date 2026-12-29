export function createBoothCommands({ db, dbRun, store, tableColumns, teamStore }) {
  const configure = db.transaction((type, count) => {
    const config = db.prepare("SELECT count FROM booth_config WHERE inspection = ?").get(type);
    if (!config) throw { status: 400, message: "부스 설정을 찾을 수 없습니다." };
    if (count < config.count) {
      const busy = db.prepare(`
        SELECT booth_num FROM booth
        WHERE inspection = ? AND booth_num > ? AND occupied_by IS NOT NULL
        ORDER BY booth_num DESC LIMIT 1
      `).get(type, count);
      if (busy) throw { status: 400, message: `부스 ${busy.booth_num}번이 사용 중이므로 삭제할 수 없습니다.` };
      db.prepare("DELETE FROM booth WHERE inspection = ? AND booth_num > ?").run(type, count);
    } else if (count > config.count) {
      const insert = db.prepare("INSERT INTO booth (inspection, booth_num) VALUES (?, ?)");
      for (let i = config.count + 1; i <= count; i++) insert.run(type, i);
    }
    db.prepare("UPDATE booth_config SET count = ? WHERE inspection = ?").run(count, type);
    return { type, events: ["booth"] };
  });

  const toggle = db.transaction(({ type, boothNum }, active) => {
    const booth = store.getBooth(type, boothNum);
    if (!active && booth.occupied_by !== null) {
      throw { status: 400, message: "사용 중인 부스는 비활성화할 수 없습니다." };
    }
    db.prepare("UPDATE booth SET active = ? WHERE inspection = ? AND booth_num = ?")
      .run(Number(active), type, boothNum);
    return { type, events: ["booth"] };
  });

  // Preserve the occupied state for auditing even if the transition rolls back.
  function changeOccupied({ type, boothNum, occupied_by, entered_at }, change) {
    let before = null;
    const result = dbRun(() => db.transaction(() => {
      const booth = store.getBooth(type, boothNum);
      before = {
        occupied_by: booth.occupied_by,
        occupied_team_id: booth.occupied_team_id ?? null,
        entered_at: booth.entered_at ?? null,
        timer_paused_at: booth.timer_paused_at ?? null,
        timer_paused_ms: booth.timer_paused_ms ?? 0,
      };
      if (before.occupied_by !== occupied_by || before.entered_at !== entered_at) {
        throw { status: 409, message: "부스 입차 정보가 변경되었습니다. 현재 팀을 다시 확인하세요." };
      }
      return change(before, Date.now());
    })());
    return { ...result, before };
  }

  function setTimer(key, paused) {
    const { type, boothNum } = key;
    return changeOccupied(key, (before, now) => {
      const pausedAt = before.timer_paused_at;
      if (paused && pausedAt !== null) throw { status: 409, message: "타이머가 이미 중단되어 있습니다." };
      if (!paused && pausedAt === null) throw { status: 409, message: "타이머가 이미 진행 중입니다." };
      const pausedMs = Math.max(0, Number(before.timer_paused_ms) || 0);
      db.prepare(`
        UPDATE booth SET timer_paused_at = ?, timer_paused_ms = ?
        WHERE inspection = ? AND booth_num = ?
      `).run(paused ? now : null, paused ? pausedMs : pausedMs + Math.max(0, now - pausedAt), type, boothNum);
      const after = store.getBoothsForType(type).find((row) => row.booth_num === boothNum);
      return { type, after, events: ["booth"] };
    });
  }

  function finishLog({ type, boothNum }, { num, teamId, stateYear, historical }, now) {
    const useId = teamId && tableColumns(db, "booth_log").has("team_id");
    const key = useId ? "team_id" : "num";
    const where = `WHERE ${key} = ? AND inspection = ? AND booth_num = ? AND year = ? AND exited_at IS NULL`;
    const params = [useId ? teamId : num, type, boothNum, stateYear];
    // 연도 전환 전의 미완료 점유는 정리하되, 새 검사 완료 이력으로 기록하지 않는다.
    const log = historical
      ? db.prepare(`DELETE FROM booth_log ${where}`).run(...params)
      : db.prepare(`UPDATE booth_log SET exited_at = ? ${where}`).run(now, ...params);
    if (log.changes !== 1) throw { status: 409, message: "부스 사용 기록이 일치하지 않습니다." };
    if (historical) return;
    if (teamId && tableColumns(db, "inspection_history").has("team_id")) {
      db.prepare("INSERT INTO inspection_history (num, inspection, timestamp, year, team_id) VALUES (?, ?, ?, ?, ?)")
        .run(num, type, now, stateYear, teamId);
    } else {
      db.prepare("INSERT INTO inspection_history (num, inspection, timestamp, year) VALUES (?, ?, ?, ?)")
        .run(num, type, now, stateYear);
    }
  }

  function exit(key) {
    const { type, boothNum } = key;
    return changeOccupied(key, (before, now) => {
      const currentYear = store.currentYear();
      const id = Number(before.occupied_team_id);
      const teamId = Number.isInteger(id) && id > 0 ? id : null;
      const canonical = teamId && teamStore?.getById ? teamStore.getById(teamId) : null;
      if (teamId && teamStore?.getById && canonical?.number !== before.occupied_by) {
        throw { status: 409, message: "부스의 팀 정보가 일치하지 않습니다." };
      }
      const num = canonical?.number ?? before.occupied_by;
      const stateYear = canonical?.year ?? currentYear;
      const historical = stateYear !== currentYear;
      finishLog(key, { num, teamId, stateYear, historical }, now);
      db.prepare(`
        UPDATE booth SET occupied_by = NULL, occupied_team_id = NULL, entered_at = NULL,
          timer_paused_at = NULL, timer_paused_ms = 0
        WHERE inspection = ? AND booth_num = ?
      `).run(type, boothNum);
      return {
        type, num, teamId, stateYear, currentYear, historical,
        logAction: historical ? "deleted_incomplete" : "closed",
        after: { occupied_by: null, occupied_team_id: null, entered_at: null, timer_paused_at: null, timer_paused_ms: 0 },
        events: ["booth", "queue"],
      };
    });
  }

  return { configure, toggle, setTimer, exit };
}
