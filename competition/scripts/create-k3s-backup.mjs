#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import archiver from "archiver";
import { crc32 } from "node:zlib";
import { openPromise } from "yauzl";
import { openReadOnlyDatabase } from "../lib/sqlite-validation.mjs";
import { checkUploadDirectory, checkUploadSize, uploadFile } from "../lib/upload-paths.mjs";
import { validateCompetitionDatabase } from "../lib/database-validation.mjs";
import { validateSupportDatabase } from "../lib/support-database-validation.mjs";
import { parseSiteConfig } from "../../shared/common/site-config.js";

// Competition and Auth run on every deployment. Each supporting database belongs
// to the site feature of the same name and is required only when it is enabled.
const DATABASES = Object.freeze([
  Object.freeze({ name: "competition", relative: "competition/competition.db" }),
  Object.freeze({ name: "auth", relative: "auth/auth.db" }),
  Object.freeze({ name: "calendar", relative: "calendar/calendar.db", feature: "calendar" }),
  Object.freeze({ name: "course", relative: "course/course.db", feature: "course" }),
  Object.freeze({ name: "email", relative: "email/email.db", feature: "email" }),
]);

export function requiredDatabases(features) {
  const enabled = new Set(features);
  return DATABASES.filter(({ feature }) => !feature || enabled.has(feature));
}

function requiredDatabaseManifest(databases) {
  return [
    "format=fsk-required-databases-v1",
    ...databases.map(({ name }) => `${name}.db`),
    "",
  ].join("\n");
}

// Artifacts of the one-shot legacy migration. A migrated deployment keeps both;
// a deployment created without migration has neither. One without the other
// rejects the backup.
const MIGRATION_ARTIFACTS = Object.freeze([
  Object.freeze({ file: "competition.db.migration.json", description: "migration report" }),
  Object.freeze({ file: ".cutover-active", description: "cutover marker" }),
]);

function assertDirectory(target, description) {
  const resolved = path.resolve(target);
  assertPathHasNoSymlink(path.parse(resolved).root, resolved, description);
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${description} must be a real directory: ${resolved}`);
  }
  const real = fs.realpathSync.native(resolved);
  if (real === path.parse(real).root) {
    throw new Error(`${description} cannot be the filesystem root`);
  }
  return real;
}

function assertPathHasNoSymlink(root, target, description) {
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new Error(`${description} escapes its root`);
  }
  let cursor = root;
  for (const component of relative.split(path.sep)) {
    cursor = path.join(cursor, component);
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      throw new Error(`${description} contains a symbolic link: ${relative}`);
    }
  }
}

function isSymbolicLink(target) {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function assertRegularFile(root, target, description) {
  try {
    assertPathHasNoSymlink(root, target, description);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(`${description} is missing: ${target}`, { cause: error });
    }
    throw error;
  }
  const stat = fs.lstatSync(target);
  if (!stat.isFile()) throw new Error(`${description} is not a regular file`);
  return stat;
}

async function snapshotDatabase(sourceRoot, source, destination, service) {
  assertRegularFile(sourceRoot, source, `${service} database`);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const database = openReadOnlyDatabase(source);
  try {
    await database.backup(destination);
  } finally {
    database.close();
  }

  const snapshot = openReadOnlyDatabase(destination);
  try {
    if (service === "competition") validateCompetitionDatabase(snapshot);
    else validateSupportDatabase(snapshot, service);
  } finally {
    snapshot.close();
  }
}

function copyFileNoFollow(sourceRoot, source, destination, description, expectedSize = null) {
  assertRegularFile(sourceRoot, source, description);
  fs.mkdirSync(path.dirname(destination), { recursive: true });

  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const sourceFd = fs.openSync(source, fs.constants.O_RDONLY | noFollow);
  let destinationFd;
  try {
    const before = fs.fstatSync(sourceFd);
    if (!before.isFile()) throw new Error(`${description} is not a regular file`);
    if (expectedSize !== null && before.size !== expectedSize) {
      throw new Error(`${description} size differs from database metadata`);
    }

    destinationFd = fs.openSync(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT |
      fs.constants.O_EXCL, 0o600);
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const hash = crypto.createHash("sha256");
    let position = 0;
    while (position < before.size) {
      const bytesRead = fs.readSync(sourceFd, buffer, 0,
        Math.min(buffer.length, before.size - position), position);
      if (bytesRead === 0) throw new Error(`${description} changed while being copied`);
      hash.update(buffer.subarray(0, bytesRead));
      for (let offset = 0; offset < bytesRead;) {
        const written = fs.writeSync(destinationFd, buffer, offset, bytesRead - offset, position);
        if (!written) throw new Error(`${description} write made no progress`);
        offset += written;
        position += written;
      }
    }
    fs.fsyncSync(destinationFd);
    if (fs.fstatSync(destinationFd).size !== before.size) throw new Error(`${description} write size mismatch`);

    const after = fs.fstatSync(sourceFd);
    const current = assertRegularFile(sourceRoot, source, description);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs || current.dev !== before.dev || current.ino !== before.ino) {
      throw new Error(`${description} changed while being copied`);
    }
    return { size: before.size, sha256: hash.digest("hex") };
  } finally {
    if (destinationFd !== undefined) fs.closeSync(destinationFd);
    fs.closeSync(sourceFd);
  }
}

function copyReferencedUploads(databasePath, sourceRoot, destinationRoot) {
  const uploadRoot = assertDirectory(sourceRoot, "Competition upload root");
  fs.mkdirSync(destinationRoot, { recursive: true });
  const database = openReadOnlyDatabase(databasePath);
  const copied = new Map();
  try {
    const directories = new Map();
    for (const row of database.prepare("SELECT id, storage_dir FROM submission").iterate()) {
      directories.set(row.id, checkUploadDirectory(uploadRoot, row));
    }
    for (const row of database.prepare("SELECT id, submission_id, stored_name, size FROM submission_file ORDER BY id").iterate()) {
      const directory = directories.get(row.submission_id);
      if (!directory) throw new Error(`submission_file ${row.id} lacks a submission`);
      const source = uploadFile(directory, row.stored_name);
      const relative = path.relative(uploadRoot, source);
      if (!copied.has(relative)) {
        copied.set(relative, copyFileNoFollow(uploadRoot, source, path.join(destinationRoot, relative),
          `submission_file ${row.id}`, row.size));
      }
      checkUploadSize(row, copied.get(relative).size);
    }
  } finally {
    database.close();
  }
  return copied;
}

function sha256File(target) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(target, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

async function writeArchive(root, destination, members) {
  const output = fs.createWriteStream(destination, { flags: "wx", mode: 0o600 });
  const archive = archiver("zip", { zlib: { level: 6 } });
  const closed = new Promise((resolve, reject) => {
    output.once("close", resolve);
    output.once("error", reject);
    archive.on("warning", reject);
    archive.on("error", reject);
  });
  try {
    archive.pipe(output);
    for (const name of members.keys()) {
      if (name.endsWith("/")) archive.append(Buffer.alloc(0), { name });
      else archive.file(path.join(root, name), { name });
    }
    await Promise.all([closed, archive.finalize()]);
  } catch (error) {
    archive.abort();
    output.destroy();
    throw error;
  }
}

// Read ZIP64 entries serially, without expanding the archive into memory.
// Only files validated in the private staging tree may be published.
async function verifyArchive(file, members) {
  const pending = new Map(members);
  const zip = await openPromise(file, { strictFileNames: true, autoClose: false });
  try {
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      const expected = pending.get(name);
      const header = await zip.readLocalFileHeaderPromise(entry);
      if (!expected || !header.fileName.equals(Buffer.from(name)) || entry.uncompressedSize !== expected.size) {
        throw new Error(`Unexpected, duplicate or incorrectly sized archive member: ${name}`);
      }
      pending.delete(name);
      if (name.endsWith("/")) continue;
      const hash = crypto.createHash("sha256");
      let checksum = 0;
      for await (const bytes of await zip.openReadStreamPromise(entry)) {
        checksum = crc32(bytes, checksum);
        hash.update(bytes);
      }
      if (entry.crc32 !== checksum || expected.sha256 !== hash.digest("hex")) {
        throw new Error(`Corrupt archive member: ${name}`);
      }
    }
    if (pending.size) throw new Error(`Missing archive member: ${pending.keys().next().value}`);
  } finally {
    zip.close();
  }
}

export async function createK3sBackup(sourceRootPath, outputPath, { features, environment } = {}) {
  if (!Array.isArray(features)) throw new Error("the enabled site features are required");
  const databases = requiredDatabases(features);
  const sourceRoot = assertDirectory(sourceRootPath, "FSK data root");
  const output = path.resolve(outputPath);
  const outputParent = path.dirname(output);
  fs.mkdirSync(outputParent, { recursive: true });
  if (fs.existsSync(output)) throw new Error(`backup output already exists: ${output}`);

  const staging = fs.mkdtempSync(path.join(outputParent, ".fsk-backup-stage-"));
  const partial = path.join(staging, "archive.partial.zip");
  const members = new Map();
  function addFile(name) {
    const file = path.join(staging, name);
    const sha256 = sha256File(file);
    members.set(name, { size: fs.statSync(file).size, sha256 });
    return sha256;
  }
  try {
    const databaseDir = path.join(staging, "db");
    for (const database of databases) {
      await snapshotDatabase(sourceRoot, path.join(sourceRoot, database.relative),
        path.join(databaseDir, `${database.name}.db`), database.name);
    }
    fs.writeFileSync(path.join(databaseDir, "required-databases.txt"),
      requiredDatabaseManifest(databases), { mode: 0o600 });

    addFile("db/required-databases.txt");
    const competitionSource = path.join(sourceRoot, "competition");
    const competitionTarget = path.join(staging, "competition");
    const presentArtifacts = MIGRATION_ARTIFACTS.filter(({ file }) =>
      fs.existsSync(path.join(competitionSource, file)) || isSymbolicLink(path.join(competitionSource, file)));
    if (presentArtifacts.length && presentArtifacts.length !== MIGRATION_ARTIFACTS.length) {
      const missing = MIGRATION_ARTIFACTS.filter((artifact) => !presentArtifacts.includes(artifact));
      throw new Error(`${missing.map(({ description }) => description).join(", ")} is missing `
        + "while the other migration artifact exists");
    }
    for (const { file, description } of presentArtifacts) {
      members.set(`competition/${file}`, copyFileNoFollow(sourceRoot, path.join(competitionSource, file),
        path.join(competitionTarget, file), description));
    }

    const uploads = copyReferencedUploads(path.join(databaseDir, "competition.db"),
      path.join(competitionSource, "uploads"), path.join(competitionTarget, "uploads"));
    members.set("competition/uploads/", { size: 0 });
    for (const [relative, metadata] of uploads) {
      members.set(`competition/uploads/${relative.split(path.sep).join("/")}`, metadata);
    }
    const hashes = Object.fromEntries(databases.map(({ name }) => [
      `${name}.db`, addFile(`db/${name}.db`),
    ]));
    fs.writeFileSync(path.join(staging, "backup.json"), `${JSON.stringify({
      format: "fsk-k3s-backup-v1",
      createdAt: new Date().toISOString(),
      databases: hashes,
      environment: environment?.trim() || sourceRoot,
      referencedUploads: uploads.size,
    }, null, 2)}\n`, { mode: 0o600 });

    addFile("backup.json");
    await writeArchive(staging, partial, members);
    await verifyArchive(partial, members);
    const sha256 = sha256File(partial);
    fs.linkSync(partial, output);
    return { output, uploadCount: uploads.size, sha256 };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

if (fileURLToPath(import.meta.url) === path.resolve(process.argv[1] || "")) {
  if (process.argv.length !== 4) {
    console.error("usage: [FEATURES=<features>] create-k3s-backup.mjs <fsk-data-root> <output.zip>");
    process.exitCode = 2;
  } else {
    try {
      // Every feature when FEATURES is unset, as for the services themselves.
      const { features } = parseSiteConfig(process.env);
      const result = await createK3sBackup(process.argv[2], process.argv[3], { features, environment: process.env.BACKUP_ENVIRONMENT });
      console.log(JSON.stringify(result));
    } catch (error) {
      console.error(`FSK backup failed: ${error.message || error}`);
      process.exitCode = 1;
    }
  }
}
