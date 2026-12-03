import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getSkillsRoot } from '../../src/skills/skill-store.ts';

/** Writes a one-file skill into the current runtime's skills root, as the Skills tab would. */
export function writeSkill(name: string, description: string): void {
  const folder = join(getSkillsRoot(), name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nFollow the ${name} steps.\n`);
}
