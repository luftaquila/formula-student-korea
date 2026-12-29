import fs from "node:fs";
import path from "node:path";

const invalidCharacters = /[\0\t\r\n\\]/;

export function uploadDirectory(root, submission) {
  const value = submission?.storage_dir;
  if (typeof value !== "string" || !value.trim() || invalidCharacters.test(value)) {
    throw new Error("submission " + (submission?.id ?? "?") + " has no canonical storage directory");
  }
  if (path.isAbsolute(value)) throw new Error("submission " + submission.id + " has an absolute storage directory");
  const directory = path.resolve(root, value);
  if (!directory.startsWith(root + path.sep) || value.split(path.sep).includes("..")) {
    throw new Error("submission storage path escapes the uploads directory");
  }
  return directory;
}

export function uploadFile(directory, storedName) {
  if (typeof storedName !== "string" || !storedName || storedName === "." || storedName === ".." ||
      invalidCharacters.test(storedName) || path.basename(storedName) !== storedName) {
    throw new Error("submission_file has an invalid stored name: " + String(storedName));
  }
  return path.join(directory, storedName);
}

// A submission with no files need not have a directory yet. Every existing
// component must nevertheless be a real directory inside the managed tree.
export function checkUploadDirectory(root, submission) {
  const directory = uploadDirectory(root, submission);
  let current = root;
  for (const part of path.relative(root, directory).split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new Error("referenced upload path contains a symbolic link: " + current);
    if (!stat.isDirectory()) throw new Error("invalid storage directory: " + current);
  }
  return directory;
}

export function checkUploadSize(row, size) {
  if (!Number.isSafeInteger(row.size) || row.size < 0 || row.size !== size) {
    throw new Error("submission_file " + row.id + " size differs from database metadata");
  }
}
