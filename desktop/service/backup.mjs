import {
  closeSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const USAGE = `Usage:
  node desktop/service/backup.mjs backup <source-db> <new-backup>
  node desktop/service/backup.mjs verify <backup>
  node desktop/service/backup.mjs restore <backup> <new-db>
  node desktop/service/backup.mjs --help`;

const SQLITE_FILES = ['', '-wal', '-shm', '-journal'];
const TIMEOUT = 5_000;

// The only schema currently managed by license-store.mjs. Whitespace and
// capitalization may differ between equivalent database files.
const LICENSE_SCHEMA = canonicalSql(`
  CREATE TABLE licenses (
    id TEXT PRIMARY KEY,
    code_digest TEXT NOT NULL UNIQUE,
    suffix TEXT NOT NULL,
    days INTEGER NOT NULL CHECK (days >= 0),
    frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1)),
    device_digest TEXT UNIQUE,
    started_at INTEGER,
    bound_at INTEGER,
    expires_at INTEGER
  ) STRICT
`);

class BackupError extends Error {}

function canonicalSql(sql) {
  return sql.replaceAll(/\s+/gu, '').replace(/;$/u, '').toLowerCase();
}

function verifyDatabase(database) {
  database.exec('PRAGMA trusted_schema = OFF');
  if (database.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
    throw new BackupError('SQLite integrity check failed.');
  }
  const objects = database
    .prepare(
      `
      SELECT type, name, sql FROM sqlite_schema
      WHERE NOT (type = 'index' AND tbl_name = 'licenses' AND sql IS NULL)
      LIMIT 2
    `,
    )
    .all();
  const [table] = objects;
  if (
    objects.length !== 1 ||
    table.type !== 'table' ||
    table.name !== 'licenses' ||
    canonicalSql(table.sql) !== LICENSE_SCHEMA
  ) {
    throw new BackupError('Database does not have the license store schema.');
  }
}

function openVerifiedDatabase(path) {
  let database;
  try {
    if (!statSync(path).isFile()) throw new BackupError('Source must be a database file.');
    database = new DatabaseSync(path, { readOnly: true, timeout: TIMEOUT });
    verifyDatabase(database);
    return database;
  } catch (error) {
    database?.close();
    if (error instanceof BackupError) throw error;
    throw new BackupError('Could not open or verify the source database.');
  }
}

export function verifyLicenseBackup(path) {
  openVerifiedDatabase(resolve(path)).close();
}

function ensureTargetIsNew(path) {
  for (const suffix of SQLITE_FILES) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) {
      throw new BackupError('Destination database or SQLite companion file already exists.');
    }
  }
}

function protectSource(source, target) {
  const realTarget = join(realpathSync(dirname(target)), basename(target));
  const normalize = process.platform === 'win32' ? (path) => path.toLowerCase() : (path) => path;
  for (const path of [source, realpathSync(source)]) {
    if (SQLITE_FILES.some((suffix) => normalize(path + suffix) === normalize(realTarget))) {
      throw new BackupError(
        'Destination must be separate from the source database and its companions.',
      );
    }
  }
}

function makeStandalone(path) {
  const database = new DatabaseSync(path, { timeout: TIMEOUT });
  try {
    const mode = database.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode;
    if (mode !== 'delete') throw new BackupError('Could not finalize a standalone snapshot.');
  } finally {
    database.close();
  }
  verifyLicenseBackup(path);
}

export async function copyLicenseDatabase(source, destination, options = {}) {
  const sourcePath = resolve(source);
  const target = resolve(destination);
  ensureTargetIsNew(target);
  const database = openVerifiedDatabase(sourcePath);
  let staging;
  try {
    protectSource(sourcePath, target);
    staging = mkdtempSync(join(dirname(target), '.license-snapshot-'));
    const snapshot = join(staging, 'snapshot.sqlite');
    closeSync(openSync(snapshot, 'wx', 0o600));
    await backup(database, snapshot, options);
    makeStandalone(snapshot);
    ensureTargetIsNew(target);
    // Publish a fully verified database in one operation. A hard link fails if
    // another process has already created the destination, even on Windows.
    try {
      linkSync(snapshot, target);
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new BackupError('Destination database or SQLite companion file already exists.');
      }
      throw new BackupError('Could not publish the database on the destination filesystem.');
    }
  } finally {
    try {
      database.close();
    } finally {
      if (staging) rmSync(staging, { recursive: true, force: true });
    }
  }
}

async function main([command, ...paths]) {
  if (command === '--help' && paths.length === 0) {
    console.log(USAGE);
    return;
  }
  const copy = command === 'backup' || command === 'restore';
  if (
    paths.length !== (copy ? 2 : 1) ||
    (!copy && command !== 'verify') ||
    paths.some((path) => !path || path.startsWith('--'))
  ) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  try {
    if (copy) await copyLicenseDatabase(...paths);
    else verifyLicenseBackup(paths[0]);
    console.log(
      { backup: 'Backup completed.', verify: 'Backup verified.', restore: 'Restore completed.' }[
        command
      ],
    );
  } catch (error) {
    console.error(
      error instanceof BackupError ? error.message : 'License database operation failed.',
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
