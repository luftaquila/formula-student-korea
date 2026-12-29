import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import Busboy from "busboy";
import { extensions } from "./session-policy.mjs";

const FILE_LIMIT = 100;
const MIME_TYPES = {
  ".pdf": ["application/pdf"],
  ".doc": ["application/msword"],
  ".docx": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".png": ["image/png"],
  ".zip": ["application/zip", "application/x-zip-compressed"],
};

function uploadError(status, message, detail) {
  return Object.assign(new Error(message), { status, detail });
}

// Resolve only after every writer closes, including cancellation. The caller
// can then either move the entire directory or safely discard it.
export async function receiveSubmission(req, tmpDir, session, {
  safeExt, inlineDisposition, createTextCharsetDetector,
}) {
  const maximum = session.max_file_size;
  const allowed = extensions(session.allowed_extensions).map(ext => "." + ext);
  let parser;
  try {
    parser = Busboy({
      headers: req.headers,
      defParamCharset: "utf8",
      // Busboy signals "limit" on equality. The byte limit is inclusive.
      limits: { files: FILE_LIMIT, fileSize: maximum + 1 },
    });
  } catch (error) {
    throw uploadError(400, "올바른 multipart 업로드 요청이 아닙니다.", {
      error: error.message, phase: "multipart_init",
    });
  }

  fs.mkdirSync(tmpDir, { recursive: true });
  const writes = [];
  const filesInfo = [];
  const mimeMismatches = [];
  let totalSize = 0;
  let failure;
  function fail(error) {
    if (failure) return;
    failure = error;
    // Do not destroy Busboy in the middle of a synchronous parser callback.
    queueMicrotask(() => {
      req.unpipe(parser);
      parser.destroy();
      req.resume();
    });
  }

  function tooLarge(filename) {
    fail(uploadError(413, `파일 용량 제한(${Math.round(maximum / 1024 / 1024)}MB)을 초과했습니다.`, {
      error: "file_size_exceeded", max_file_size: maximum, total_size: totalSize, filename,
    }));
  }

  function aborted() {
    fail(uploadError(400, "업로드가 중단되었습니다.", { error: "upload_aborted", phase: "multipart_read" }));
  }

  parser.on("file", (_, stream, info) => {
    stream.on("error", error => fail(uploadError(400, "업로드 중 오류가 발생했습니다.", {
      error: error.message, phase: "multipart_read",
    })));
    if (failure) return stream.resume();
    const ext = path.extname(info.filename || "").toLowerCase();
    if (allowed.length && !allowed.includes(ext)) {
      fail(uploadError(400, `허용되지 않는 파일 형식입니다. (허용: ${allowed.join(", ")})`, {
        error: "invalid_extension", filename: info.filename, ext, allowed,
      }));
      return stream.resume();
    }
    if (MIME_TYPES[ext] && !MIME_TYPES[ext].includes(info.mimeType)) {
      mimeMismatches.push({ filename: info.filename, ext, mime: info.mimeType });
    }
    const stored = randomUUID() + safeExt(info.filename);
    const inline = inlineDisposition(info.filename, info.mimeType);
    const detector = inline?.startsWith("text/") ? createTextCharsetDetector() : null;
    const file = {
      original_name: info.filename, stored_name: stored, size: 0,
      mime_type: info.mimeType || "", text_charset: "",
    };
    filesInfo.push(file);
    stream.on("limit", () => tooLarge(info.filename));
    stream.on("data", chunk => {
      if (failure) return;
      file.size += chunk.length;
      totalSize += chunk.length;
      if (totalSize > maximum) return tooLarge(info.filename);
      detector?.write(chunk);
    });
    const output = fs.createWriteStream(path.join(tmpDir, stored));
    writes.push(pipeline(stream, output)
      .then(() => { file.text_charset = detector?.finish() || ""; })
      .catch(error => fail(uploadError(500, "파일 저장 중 오류가 발생했습니다.", {
        error: error.message, phase: "write_stream",
      }))));
  });
  parser.on("filesLimit", () => fail(uploadError(400, "파일 수가 100개를 초과했습니다.", {
    error: "files_limit_exceeded", limit: FILE_LIMIT,
  })));
  parser.on("error", error => fail(uploadError(400, "업로드 중 오류가 발생했습니다.", {
    error: error.message, phase: "multipart_read",
  })));
  req.once("aborted", aborted);
  req.once("error", aborted);
  try {
    await new Promise(resolve => {
      parser.once("close", resolve);
      req.pipe(parser);
    });
    await Promise.all(writes);
    if (failure) throw failure;
    if (!filesInfo.length) throw uploadError(400, "파일을 선택하세요.", { error: "no_files" });
    return { filesInfo, mimeMismatches, totalSize };
  } finally {
    req.off("aborted", aborted);
    req.off("error", aborted);
  }
}
