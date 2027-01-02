import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { copyLicenseDatabase, verifyLicenseBackup } from './backup.mjs';
import { digest, openLicenseStore } from './license-store.mjs';

const script = fileURLToPath(new URL('./backup.mjs', import.meta.url));
const scratch = fileURLToPath(new URL('../../.local-tests/k2/', import.meta.url));
const now = 1_800_000_000_000;

function fixture(t) {
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const directory = mkdtempSync(join(scratch, 'backup-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function cli(...args) {
  const result = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', script, ...args],
    {
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
  assert.ifError(result.error);
  return result;
}

function createEmptyLicenseDatabase(path) {
  openLicenseStore(path).close();
}

test('backs up a live WAL database and restores device bindings and freeze state', async (t) => {
  const directory = fixture(t);
  const source = join(directory, 'source.sqlite');
  const snapshot = join(directory, 'snapshot.sqlite');
  const restored = join(directory, 'restored.sqlite');
  const writer = new DatabaseSync(source);
  const store = openLicenseStore(source);
  const activeDevice = digest('test active device');
  const frozenDevice = digest('test frozen device');
  const [activeCode, frozenCode] = store.create(2, 7);
  const expiry = { expiresAt: now + 7 * 86_400_000 };
  let frozenId;
  let fixtureIds;
  let licenseCount;

  try {
    writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
    assert.deepEqual(
      store.activate(digest(activeCode.replaceAll('-', '')), activeDevice, now),
      expiry,
    );
    assert.deepEqual(
      store.activate(digest(frozenCode.replaceAll('-', '')), frozenDevice, now),
      expiry,
    );
    frozenId = store.list(now).find((license) => license.device === frozenDevice.slice(0, 12)).id;
    assert.equal(store.update(frozenId, 'freeze', undefined, now), null);
    store.create(120, 0);
    fixtureIds = new Set(
      store
        .list(now)
        .filter((license) => license.days === 0)
        .map(({ id }) => id),
    );
    let concurrentWrite = false;
    writer.exec('BEGIN IMMEDIATE; UPDATE licenses SET days = 1 WHERE days = 0');
    await copyLicenseDatabase(source, snapshot, {
      rate: 1,
      progress() {
        if (!concurrentWrite) {
          writer.exec('COMMIT');
          store.create(2, 0);
          concurrentWrite = true;
        }
      },
    });
    assert.ok(concurrentWrite);
    licenseCount = store.list(now).length;
    assert.deepEqual(cli('verify', snapshot).stdout, 'Backup verified.\n');
    assert.deepEqual(
      readdirSync(directory).filter((path) => path.startsWith('snapshot')),
      ['snapshot.sqlite'],
    );
  } finally {
    store.close();
    writer.close();
  }

  const result = cli('restore', snapshot, restored);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'Restore completed.\n');
  const recovered = openLicenseStore(restored);
  try {
    assert.deepEqual(recovered.verify(activeDevice, now), expiry);
    assert.equal(recovered.verify(frozenDevice, now), null);
    const licenses = recovered.list(now);
    assert.ok(licenses.length === licenseCount || licenses.length === licenseCount - 2);
    const fixtureDays = new Set(
      licenses.filter((license) => fixtureIds.has(license.id)).map((license) => license.days),
    );
    assert.ok(fixtureDays.size === 1 && (fixtureDays.has(0) || fixtureDays.has(1)));
    const frozen = licenses.find((license) => license.id === frozenId);
    assert.equal(frozen.status, 'frozen');
    assert.equal(frozen.device, frozenDevice.slice(0, 12));
    assert.equal(recovered.update(frozenId, 'unfreeze', undefined, now), null);
    assert.deepEqual(recovered.verify(frozenDevice, now), expiry);
  } finally {
    recovered.close();
  }
});

test('refuses existing targets and their SQLite companion files', async (t) => {
  const directory = fixture(t);
  const source = join(directory, 'source.sqlite');
  const target = join(directory, 'target.sqlite');
  createEmptyLicenseDatabase(source);
  assert.equal(cli('backup', source, target).status, 0);
  assert.equal(cli('backup', source, target).status, 1);
  assert.equal(cli('backup', source, source + '-wal').status, 1);
  assert.ok(!readdirSync(directory).includes('source.sqlite-wal'));
  assert.equal(cli('restore', target, source).status, 1);
  verifyLicenseBackup(target);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const blocked = join(directory, `blocked${suffix}.sqlite`);
    writeFileSync(blocked + suffix, 'test companion');
    assert.equal(cli('backup', source, blocked).status, 1);
    assert.ok(!readdirSync(directory).includes(`blocked${suffix}.sqlite`));
  }
  assert.ok(!readdirSync(directory).some((path) => path.startsWith('.license-snapshot-')));
});

test('refuses corrupt and unrelated databases and cleans up a failed copy', async (t) => {
  const directory = fixture(t);
  const source = join(directory, 'source.sqlite');
  const corrupt = join(directory, 'corrupt.sqlite');
  const unrelated = join(directory, 'unrelated.sqlite');
  const target = join(directory, 'target.sqlite');
  createEmptyLicenseDatabase(source);
  writeFileSync(corrupt, 'synthetic corrupt SQLite data');
  const database = new DatabaseSync(unrelated);
  try {
    database.exec('CREATE TABLE licenses (id TEXT PRIMARY KEY) STRICT');
  } finally {
    database.close();
  }
  for (const invalid of [corrupt, unrelated]) {
    const verification = cli('verify', invalid);
    assert.equal(verification.status, 1);
    assert.equal(verification.stdout, '');
    assert.ok(!verification.stderr.includes(directory));
    assert.equal(cli('restore', invalid, target).status, 1);
  }

  // Simulate another process reserving a companion file before publication.
  await assert.rejects(
    copyLicenseDatabase(source, target, {
      rate: 1,
      progress() {
        writeFileSync(target + '-wal', 'test companion');
      },
    }),
    /companion file already exists/,
  );
  assert.ok(!readdirSync(directory).includes('target.sqlite'));
  assert.ok(!readdirSync(directory).some((path) => path.startsWith('.license-snapshot-')));
});

test('prints help and rejects incorrect CLI arguments', () => {
  const help = cli('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /backup <source-db> <new-backup>/u);
  for (const args of [
    [],
    ['unknown', 'db'],
    ['verify'],
    ['backup', 'db'],
    ['restore', '--help', 'db'],
  ]) {
    const result = cli(...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage:/u);
  }
});
