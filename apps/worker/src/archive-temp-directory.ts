import { tmpdir } from 'node:os';
import { isAbsolute } from 'node:path';

export function resolveArchiveTempDirectory(directory?: string): string {
  const configured = directory?.trim();
  if (configured !== undefined && !isAbsolute(configured)) {
    throw new TypeError('RESULT_ASSET_ARCHIVE_DIR must be an absolute directory');
  }
  return configured ?? tmpdir();
}
