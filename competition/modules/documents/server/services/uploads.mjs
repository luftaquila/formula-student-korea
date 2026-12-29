import { uploadDirectory, uploadFile, checkUploadDirectory, checkUploadSize } from "../../../../lib/upload-paths.mjs";
import fs from "fs";
import path from "path";

export function createUploadStorage({ options, logger, db }) {
  const removeDirectory =
    options.removeDirectory || ((dir) => fs.rmSync(dir, { recursive: true, force: true }));

  // 업로드 디렉토리 생성
  const UPLOADS_DIR = path.resolve(options.uploadsDir || "./data/uploads");

  let UPLOADS_REAL_DIR = null;

  let TMP_DIR = null;

  function safeExt(filename) {
    const ext = path.extname(filename || "").toLowerCase();
    return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : "";
  }

  function rmDir(dir, { logFailure = true, req = null } = {}) {
    try {
      removeDirectory(dir);
      return { removed: true, error: null };
    } catch (err) {
      if (logFailure) logger.warn(req, "file.cleanup", { error: err.message, dir });
      return { removed: false, error: err.message || String(err) };
    }
  }

  function logCleanupFailures(req, action, target, context, cleanup) {
    const failed = cleanup.filter((item) => !item.removed);
    if (failed.length === 0) return;
    logger.warn(
      req,
      action,
      {
        error: "partial_file_cleanup",
        reason: "partial_file_cleanup",
        ...context,
        failed_cleanup: failed,
      },
      target,
    );
  }

  function submissionUploadDir(submission) {
    if (!UPLOADS_REAL_DIR) throw new Error("managed uploads directory is not initialized");
    return uploadDirectory(UPLOADS_REAL_DIR, submission);
  }

  function inspectSubmissionFile(submission, file) {
    const directory = checkUploadDirectory(UPLOADS_REAL_DIR, submission);
    const target = uploadFile(directory, file.stored_name);
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) throw new Error("referenced upload path contains a symbolic link: " + target);
    if (!stat.isFile()) throw new Error("referenced upload is not a regular file: " + target);
    return { target, size: stat.size };
  }

  function checkedSubmissionFile(submission, file) {
    const { target, size } = inspectSubmissionFile(submission, file);
    checkUploadSize(file, size);
    return target;
  }

  function assertExistingPathComponentsAreNotSymlinks(target) {
    const parsed = path.parse(target);
    let cursor = parsed.root;
    const components = path.relative(parsed.root, target).split(path.sep).filter(Boolean);
    for (const component of components) {
      cursor = path.join(cursor, component);
      let stat;
      try {
        stat = fs.lstatSync(cursor);
      } catch (error) {
        if (error?.code === "ENOENT") return;
        throw error;
      }
      if (stat.isSymbolicLink()) {
        throw new Error(`uploads directory path contains a symbolic link: ${cursor}`);
      }
    }
  }

  function cleanupManagedUploads() {
    const configuredRoot = path.resolve(UPLOADS_DIR);
    let root = configuredRoot;
    const referencedRows = db.prepare(`
      SELECT s.id AS submission_id, s.storage_dir, f.id, f.stored_name, f.size
      FROM submission_file f JOIN submission s ON s.id = f.submission_id
    `).all();
    const submissions = db.prepare("SELECT id, storage_dir FROM submission").all();
    const referenced = new Set();
    const deleted = [];
    try {
      assertExistingPathComponentsAreNotSymlinks(configuredRoot);
      if (!fs.existsSync(configuredRoot)) fs.mkdirSync(configuredRoot, { recursive: true });
      assertExistingPathComponentsAreNotSymlinks(configuredRoot);
      const configuredStat = fs.lstatSync(configuredRoot);
      if (configuredStat.isSymbolicLink() || !configuredStat.isDirectory()) {
        throw new Error("uploads directory must be a real directory, not a symbolic link");
      }
      root = fs.realpathSync.native(configuredRoot);
      if (root === path.parse(root).root)
        throw new Error("filesystem root cannot be used as the uploads directory");
      UPLOADS_REAL_DIR = root;
      for (const submission of submissions) checkUploadDirectory(root, submission);
      TMP_DIR = path.join(root, "_tmp");
      fs.mkdirSync(TMP_DIR, { recursive: true });
      for (const file of referencedRows) {
        const submission = { id: file.submission_id, storage_dir: file.storage_dir };
        const { target, size } = inspectSubmissionFile(submission, file);
        referenced.add(target);
        if (file.size !== size) {
          logger.warn(null, "file.size_mismatch", {
            error: "upload_size_mismatch", submission_id: submission.id, file_id: file.id,
            expected: file.size, actual: size,
          }, String(file.id));
        }
      }
      const walk = (directory) => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const target = path.join(directory, entry.name);
          if (target === TMP_DIR) {
            for (const temp of fs.readdirSync(target))
              deleted.push(path.relative(root, path.join(target, temp)));
            fs.rmSync(target, { recursive: true, force: true });
            fs.mkdirSync(target, { recursive: true });
          } else if (entry.isDirectory()) {
            walk(target);
            if (fs.readdirSync(target).length === 0) fs.rmdirSync(target);
          } else if (!entry.isFile() || !referenced.has(path.resolve(target))) {
            fs.rmSync(target, { recursive: true, force: true });
            deleted.push(path.relative(root, target));
          }
        }
      };
      walk(root);
      logger.log(null, "file.startup_cleanup", {
        uploadRoot: root,
        referencedFiles: referenced.size,
        deletedCount: deleted.length,
        deleted,
      });
    } catch (error) {
      logger.warn(null, "file.startup_cleanup", {
        error: error.message || String(error),
        uploadRoot: root,
        deletedCount: deleted.length,
        deleted,
      });
      throw new Error(`managed upload cleanup failed: ${error.message || error}`);
    }
  }

  return {
    UPLOADS_DIR,
    readTMP_DIR: () => TMP_DIR,
    safeExt,
    rmDir,
    logCleanupFailures,
    submissionUploadDir,
    checkedSubmissionFile,
    cleanupManagedUploads,
  };
}
