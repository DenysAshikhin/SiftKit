import Database from 'better-sqlite3';

import {
  readRuntimeDatabaseImage,
  writeRuntimeDatabaseImage,
  type RuntimeDatabase,
} from '../../src/state/runtime-db.ts';

/** SQLite header bytes 18 and 19 hold the file format read/write version; 2 marks a WAL database. */
const SQLITE_FILE_FORMAT_VERSION_OFFSET = 18;
const SQLITE_WAL_FILE_FORMAT_VERSION = 2;
const SQLITE_LEGACY_FILE_FORMAT_VERSION = 1;

function isWalDatabaseImage(image: Buffer): boolean {
  return image[SQLITE_FILE_FORMAT_VERSION_OFFSET] === SQLITE_WAL_FILE_FORMAT_VERSION
    && image[SQLITE_FILE_FORMAT_VERSION_OFFSET + 1] === SQLITE_WAL_FILE_FORMAT_VERSION;
}

/**
 * A WAL image carries bytes that send SQLite looking for the `-wal` sidecar a detached image has no
 * beside, so `new Database(image)` fails with `unable to open database file`. The serialized copy
 * already holds the WAL's pages, so the image opens on its own once those two bytes are reset. Only
 * a file-stored runtime database is WAL-marked; the image is copied, never edited in place, because a
 * closed memory image is the registry's own.
 */
function detachDatabaseImage(image: Buffer): Buffer {
  if (!isWalDatabaseImage(image)) return image;
  const detached = Buffer.from(image);
  detached[SQLITE_FILE_FORMAT_VERSION_OFFSET] = SQLITE_LEGACY_FILE_FORMAT_VERSION;
  detached[SQLITE_FILE_FORMAT_VERSION_OFFSET + 1] = SQLITE_LEGACY_FILE_FORMAT_VERSION;
  return detached;
}

/** A detached raw copy of what is stored at the path, open or closed, with no bootstrap; the caller closes it. */
export function openStoredRuntimeDatabase(databasePath: string): RuntimeDatabase {
  const image = readRuntimeDatabaseImage(databasePath);
  if (image === null) throw new Error(`No runtime database is stored at ${databasePath}.`);
  return new Database(detachDatabaseImage(image));
}

/** Edits the stored database raw, with no bootstrap; `empty` starts from a blank database instead. */
export function rewriteStoredRuntimeDatabase<T>(
  databasePath: string,
  edit: (database: RuntimeDatabase) => T,
  start: 'stored' | 'empty' = 'stored',
): T {
  const database = start === 'empty' ? new Database(':memory:') : openStoredRuntimeDatabase(databasePath);
  try {
    const result = edit(database);
    writeRuntimeDatabaseImage(databasePath, database.serialize());
    return result;
  } finally {
    database.close();
  }
}
