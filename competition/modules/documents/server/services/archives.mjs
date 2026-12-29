import fs from "node:fs";
import path from "node:path";

function safeName(name) {
  const clean = String(name ?? "").replace(/[/\\:*?"<>|\x00-\x1f]/g, "_");
  return !clean || clean === "." || clean === ".." ? "_" : clean;
}

function teamLabel(entries, num) {
  const entry = entries[num];
  return entry ? `${num}_${entry.univ}_${entry.team}` : String(num);
}

function uniqueName(used, parts) {
  const name = parts.map(safeName).join("/");
  const ext = path.posix.extname(name);
  let candidate = name;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${name.slice(0, name.length - ext.length)} (${suffix++})${ext}`;
  }
  used.add(candidate);
  return candidate;
}

export function createDocumentArchives({ db, logger, checkedSubmissionFile, createArchive, fetchEntries }) {
  function send(req, res, { action, target, context, details, filename, files }) {
    if (!files.length) return res.status(404).send("다운로드할 파일이 없습니다.");
    const used = new Set();
    const members = [];
    for (const { submission, file, folders = [] } of files) {
      try {
        const diskPath = checkedSubmissionFile(submission, file);
        const name = uniqueName(used, [...folders, file.original_name]);
        members.push({ diskPath, name, file });
      } catch (error) {
        logger.warn(req, action, {
          ...context, submission_id: submission.id, file_id: file.id,
          error: error.message, phase: "archive_preflight",
        }, target);
        return res.status(500).send("제출 파일을 확인할 수 없습니다.");
      }
    }

    let archive;
    let input;
    let count = 0;
    let failed = false;
    function fail(error) {
      if (failed) return;
      failed = true;
      logger.warn(req, action, { ...context, error: error.message }, target);
      input?.destroy();
      archive?.unpipe?.(res);
      archive?.abort?.();
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      res.removeHeader("Content-Disposition");
      res.removeHeader("Content-Type");
      res.status(500).send("압축 중 오류가 발생했습니다.");
    }

    // Open a single file at a time. Rejected reads and client disconnects
    // terminate the stream and cannot be followed by a success audit.
    function next() {
      if (failed) return;
      try {
        if (count === members.length) {
          input = null;
          archive.finalize().catch(fail);
          return;
        }
        const { diskPath, name, file } = members[count];
        const stream = fs.createReadStream(diskPath);
        input = stream;
        stream.on("error", fail);
        stream.on("end", () => {
          if (stream.bytesRead !== file.size) fail(new Error("Incomplete submission file"));
        });
        archive.append(stream, { name });
      } catch (error) {
        fail(error);
      }
    }

    try {
      archive = createArchive("zip", { zlib: { level: 5 } });
      archive.on("warning", fail);
      archive.on("error", fail);
      archive.on("entry", () => {
        count++;
        next();
      });
      res.once("error", fail);
      res.once("close", () => {
        if (!res.writableFinished) fail(new Error("Archive download interrupted"));
      });
      res.once("finish", () => {
        if (failed) return;
        if (count !== members.length) return fail(new Error("Incomplete archive"));
        logger.log(req, action, { ...context, ...details, files: count }, target);
      });
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(safeName(filename))}`);
      archive.pipe(res);
      next();
    } catch (error) {
      fail(error);
    }
  }

  async function submissionZip(req, res, sub, { admin = false } = {}) {
    const action = admin ? "file.admin_zip" : "file.zip";
    const year = sub.session_year;
    const files = db.prepare("SELECT * FROM submission_file WHERE submission_id = ? ORDER BY id")
      .all(sub.id).map(file => ({ submission: sub, file }));
    const suffix = admin && files.length
      ? "_" + teamLabel(await fetchEntries(year, req, action), sub.team_num) : "";
    send(req, res, {
      action, target: `#${sub.team_num}`, files,
      filename: `${sub.session_name || sub.session_id}${suffix}.zip`,
      context: { year, submission_id: sub.id, team_num: sub.team_num },
      details: { session_name: sub.session_name },
    });
  }

  async function latestZip(req, res, { year, session, filename, sessionCount }) {
    const action = session ? "session.archive" : "year.archive";
    const entries = await fetchEntries(year, req, action);
    const rows = db.prepare(`
      WITH latest AS (
        SELECT MAX(sub.id) AS id, sub.session_id, sub.team_num, s.name
        FROM submission sub JOIN session s ON s.id = sub.session_id
        WHERE ${session ? "s.id" : "s.year"} = ?
        GROUP BY sub.session_id, sub.team_num
      )
      SELECT f.*, l.session_id, l.team_num, l.name, sub.storage_dir
      FROM latest l JOIN submission sub ON sub.id = l.id
      JOIN submission_file f ON f.submission_id = l.id
      ORDER BY l.session_id, l.team_num, f.id
    `).all(session?.id ?? year);
    const files = rows.map(file => ({
      submission: { id: file.submission_id, storage_dir: file.storage_dir },
      file, folders: [file.name, teamLabel(entries, file.team_num)],
    }));
    send(req, res, {
      action, target: session?.name || String(year), filename, files,
      context: { year, session_id: session?.id },
      details: session
        ? { session_name: session.name, teams: new Set(rows.map(row => row.team_num)).size }
        : { sessions: sessionCount },
    });
  }

  return { latestZip, submissionZip };
}
