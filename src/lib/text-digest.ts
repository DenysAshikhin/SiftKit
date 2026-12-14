import { createHash } from 'node:crypto';

export function digestText(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
