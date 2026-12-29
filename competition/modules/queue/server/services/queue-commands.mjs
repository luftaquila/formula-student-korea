// Each command commits its queue, current state and event log together. The
// caller publishes only the returned invalidations, in order, after commit.
export function createQueueCommands({ db, store }) {
  function record(event, { type, num, year }, now) {
    db.prepare(
      "INSERT INTO queue_log (event, num, inspection, timestamp, year) VALUES (?, ?, ?, ?, ?)",
    ).run(event, num, type, now, year);
  }

  function requireOpen(type, kiosk = false) {
    const inspection = db.prepare("SELECT active, hidden_from_register FROM inspection WHERE type = ?").get(type);
    if (!inspection?.active) throw { status: 400, message: "대기열이 비활성화 상태입니다." };
    if (kiosk && inspection.hidden_from_register) {
      throw { status: 403, message: "접수할 수 없는 검차 종류입니다." };
    }
  }

  function clearPenalty({ type, num, year }) {
    db.prepare("DELETE FROM cancel_penalty WHERE num = ? AND inspection = ? AND year = ?").run(num, type, year);
  }

  const register = db.transaction((input) => {
    const { type, num, phone, year, kiosk } = input;
    requireOpen(type, kiosk);
    const now = Date.now();
    const penalty = db.prepare("SELECT until FROM cancel_penalty WHERE num = ? AND inspection = ? AND year = ?")
      .get(num, type, year);
    if (penalty && penalty.until > now) {
      const remaining = Math.ceil((penalty.until - now) / 60_000);
      throw { status: 403, code: "cancel_penalty", message: JSON.stringify({ remaining, until: penalty.until }) };
    }
    if (penalty) clearPenalty(input);

    store.addCurrentInspection(num, phone, type, year);
    store.insertQueueRow(type, num, phone, now, year);
    record("register", input, now);
    return { type, events: ["queue"] };
  });

  const restore = db.transaction((input) => {
    const { type, num, year, active } = input;
    if (!active) throw { status: 409, message: "비활성화된 엔트리의 대기열 상태는 복구할 수 없습니다." };
    requireOpen(type);
    const now = Date.now();
    const penalty = db.prepare(`
      SELECT phone, queue_timestamp FROM cancel_penalty
      WHERE num = ? AND inspection = ? AND year = ? AND until > ?
    `).get(num, type, year, now);
    if (!penalty) throw { status: 404, message: "적용 중인 페널티가 없습니다." };
    if (!penalty.phone || penalty.queue_timestamp == null) {
      throw { status: 409, message: "취소 당시 대기열 정보가 없어 원래 순번으로 복구할 수 없습니다." };
    }
    if (store.getQueueRow(type, num, year)) {
      throw { status: 409, message: "이미 대기열에 등록된 엔트리입니다." };
    }
    store.addCurrentInspection(num, penalty.phone, type, year);
    store.insertQueueRow(type, num, penalty.phone, penalty.queue_timestamp, year);
    clearPenalty(input);
    record("restore", input, now);
    return { type, queueTimestamp: penalty.queue_timestamp, events: ["queue", "penalties"] };
  });

  function waitingBefore({ type, num, year }, missing) {
    const settings = store.getInspectionSettings(type);
    const entry = store.getQueueRow(type, num, year);
    if (!entry) throw { status: 400, message: missing };
    const rank = settings.smsRank;
    const advance = settings.sms
      ? { rank, previousNum: store.getAdvanceTarget(type, year, rank)?.num }
      : null;
    return { entry, advance, penaltyMinutes: settings.cancelPenalty };
  }

  function leaveWaiting({ type, num, year }, requireCurrent) {
    const current = store.getCurrentEntry(num, year);
    if (!current && requireCurrent) throw { status: 400, message: "현재 등록 상태를 찾을 수 없습니다." };
    store.deleteQueueRow(type, num, year);
    if (current) {
      const remaining = current.inspections.filter((item) => item !== type);
      store.setCurrentInspections(num, current.phone, remaining, year);
    }
  }

  const cancel = db.transaction((input) => {
    const { type, num, year } = input;
    const { entry, advance, penaltyMinutes } = waitingBefore(input, "존재하지 않는 엔트리입니다.");
    const now = Date.now();
    leaveWaiting(input, true);
    let appliedPenalty = null;
    if (penaltyMinutes > 0) {
      const until = now + penaltyMinutes * 60_000;
      appliedPenalty = { minutes: penaltyMinutes, until };
      db.prepare(`
        INSERT OR REPLACE INTO cancel_penalty (num, inspection, year, until, phone, queue_timestamp)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(num, type, year, until, entry.phone, entry.timestamp);
    }
    record("cancel", input, now);
    return { type, year, advance, appliedPenalty, events: ["queue", "penalties"] };
  });

  const enter = db.transaction((input) => {
    const { type, num, year, boothNum, teamId } = input;
    const { advance } = waitingBefore(input, "대기열에 존재하지 않는 엔트리입니다.");
    const booth = store.getBooth(type, boothNum);
    if (!booth.active) throw { status: 400, message: "비활성화된 부스입니다." };
    if (booth.occupied_by !== null) throw { status: 400, message: "이미 사용 중인 부스입니다." };

    const now = Date.now();
    leaveWaiting(input, false);
    db.prepare(`
      UPDATE booth SET occupied_by = ?, occupied_team_id = ?, entered_at = ?,
        timer_paused_at = NULL, timer_paused_ms = 0
      WHERE inspection = ? AND booth_num = ?
    `).run(num, teamId, now, type, boothNum);
    db.prepare(`
      INSERT INTO booth_log (num, inspection, booth_num, entered_at, created_at, year)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(num, type, boothNum, now, now, year);
    record("enter", input, now);
    return { type, year, advance, events: ["booth", "queue"] };
  });

  return { register, restore, cancel, enter };
}
