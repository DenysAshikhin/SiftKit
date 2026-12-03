import { readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { z } from '../../lib/zod.ts';

/** A path that is absent, not a directory, or not readable; listing it offers nothing rather than failing the UI. */
export const UnlistablePathErrorSchema = z.object({ code: z.enum(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']) });

/** The directory names directly under `dir`, sorted. */
export function subdirectories(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

/** The folder above `dir`, or null at a root. */
export function parentFolder(dir: string): string | null {
  const parent = dirname(dir);
  return parent === dir ? null : parent;
}

/** `/cd`'s target, resolved against `cwd` with surrounding quotes stripped; throws unless it is a directory. */
export function resolveDirectory(cwd: string, path: string): string {
  const target = resolve(cwd, path.replace(/^"(.*)"$/u, '$1'));
  if (statSync(target, { throwIfNoEntry: false })?.isDirectory() !== true) throw new Error(`Not a directory: ${target}`);
  return target;
}
