import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DAY_MS = 86_400_000;

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function licenseStatus(license, now) {
  if (license.frozen) return 'frozen';
  if (license.expires_at !== null && license.expires_at <= now) return 'expired';
  return license.device_digest === null ? 'unused' : 'active';
}

export function openLicenseStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(path, { timeout: 5_000 });

  try {
    return prepareLicenseStore(database);
  } catch (error) {
    database.close();
    throw error;
  }
}

function prepareLicenseStore(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS licenses (
      id TEXT PRIMARY KEY,
      code_digest TEXT NOT NULL UNIQUE,
      suffix TEXT NOT NULL,
      days INTEGER NOT NULL CHECK (days >= 0),
      frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1)),
      device_digest TEXT UNIQUE,
      started_at INTEGER,
      bound_at INTEGER,
      expires_at INTEGER
    ) STRICT;
  `);

  const getByCode = database.prepare('SELECT * FROM licenses WHERE code_digest = ?');
  const getByDevice = database.prepare('SELECT * FROM licenses WHERE device_digest = ?');
  const getById = database.prepare('SELECT * FROM licenses WHERE id = ?');
  const listAll = database.prepare('SELECT * FROM licenses ORDER BY rowid DESC');
  const insert = database.prepare(
    'INSERT INTO licenses (id, code_digest, suffix, days) VALUES (?, ?, ?, ?)',
  );
  const bind = database.prepare(`
    UPDATE licenses SET device_digest = ?, started_at = ?, bound_at = ?, expires_at = ? WHERE id = ?
  `);
  const unbind = database.prepare(
    'UPDATE licenses SET device_digest = NULL, bound_at = NULL WHERE id = ?',
  );
  const setFrozen = database.prepare('UPDATE licenses SET frozen = ? WHERE id = ?');
  const extend = database.prepare(
    'UPDATE licenses SET days = days + ?, expires_at = ? WHERE id = ?',
  );

  function write(operation) {
    database.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      database.exec('COMMIT');
      return result;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    create(count, days) {
      return write(() => {
        const codes = [];
        for (let index = 0; index < count; index++) {
          const code = randomBytes(20).toString('hex').toUpperCase();
          insert.run(randomUUID(), digest(code), code.slice(-4), days);
          codes.push(code.match(/.{5}/g).join('-'));
        }
        return codes;
      });
    },

    list(now) {
      return listAll.all().map((license) => ({
        id: license.id,
        suffix: license.suffix,
        status: licenseStatus(license, now),
        device: license.device_digest?.slice(0, 12) ?? null,
        boundAt: license.bound_at,
        expiresAt: license.expires_at,
        days: license.days,
      }));
    },

    activate(codeDigest, deviceDigest, now) {
      return write(() => {
        const license = getByCode.get(codeDigest);
        if (!license) return null;
        const status = licenseStatus(license, now);
        if (status === 'frozen' || status === 'expired') return null;
        if (license.device_digest === deviceDigest) return { expiresAt: license.expires_at };
        if (license.device_digest !== null || getByDevice.get(deviceDigest)) return null;

        const startedAt = license.started_at ?? now;
        const expiresAt =
          license.started_at === null && license.days > 0
            ? startedAt + license.days * DAY_MS
            : license.expires_at;
        bind.run(deviceDigest, startedAt, now, expiresAt, license.id);
        return { expiresAt };
      });
    },

    verify(deviceDigest, now) {
      const license = getByDevice.get(deviceDigest);
      if (!license || licenseStatus(license, now) !== 'active') return null;
      return { expiresAt: license.expires_at };
    },

    update(id, action, days, now) {
      return write(() => {
        const license = getById.get(id);
        if (!license) return 'not_found';

        switch (action) {
          case 'freeze':
            setFrozen.run(1, id);
            break;
          case 'unfreeze':
            setFrozen.run(0, id);
            break;
          case 'unbind':
            unbind.run(id);
            break;
          case 'extend': {
            if (license.days === 0) return 'license_permanent';
            const expiresAt =
              license.expires_at === null
                ? null
                : Math.max(now, license.expires_at) + days * DAY_MS;
            extend.run(days, expiresAt, id);
            break;
          }
        }

        return null;
      });
    },

    close() {
      database.close();
    },
  };
}
