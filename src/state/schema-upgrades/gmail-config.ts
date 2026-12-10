import { z } from '../../lib/zod.ts';
import type { RuntimeDatabase } from '../database-handle.ts';

const ColumnNameRowsSchema = z.array(z.object({ name: z.string() }));
/** The `sqlite_master` row naming `app_config`, or `undefined` when the table is not there at all. */
const AppConfigTableSchema = z.object({ name: z.string() }).optional();

/**
 * Schema 105 -> 106: `app_config` gains `gmail_json`, the stored Gmail section. A missing
 * `app_config` is a corrupted file, not a case to paper over, so it throws and the caller's
 * transaction leaves the marker at 105.
 */
export function upgradeGmailConfig(database: RuntimeDatabase): void {
  const appConfigTable = AppConfigTableSchema.parse(
    database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_config'").get(),
  );
  if (appConfigTable === undefined) {
    throw new Error('Schema 105 is missing app_config; cannot add gmail_json.');
  }
  const columns = ColumnNameRowsSchema.parse(
    database.prepare('SELECT name FROM pragma_table_info(?)').all('app_config'),
  ).map((row) => row.name);
  if (!columns.includes('gmail_json')) {
    database.exec("ALTER TABLE app_config ADD COLUMN gmail_json TEXT NOT NULL DEFAULT '{}'");
  }
}
