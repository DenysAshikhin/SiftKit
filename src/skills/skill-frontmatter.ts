import type { SkillDocument } from '@siftkit/contracts';

const BLOCK_SCALAR = /^[>|][+-]?$/u;
// Values a YAML parser would not read back as the same plain string.
const NEEDS_QUOTES = /^["'>|\-?:,[\]{}#&*!%@`]|: | #/u;

function unquote(value: string): string {
  const quote = value[0];
  return value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote) ? value.slice(1, -1) : value;
}

/** Reads the flat `key: value` frontmatter of SKILL.md. Throws a user-facing Error. */
export function parseSkillMarkdown(text: string): Pick<SkillDocument, 'name' | 'description' | 'body'> {
  const lines = text.split('\n');
  if (lines[0] !== '---') {
    throw new Error('SKILL.md must start with a "---" frontmatter line');
  }
  const close = lines.indexOf('---', 1);
  if (close < 0) {
    throw new Error('SKILL.md frontmatter is not closed with "---"');
  }
  const values = new Map<string, string>();
  for (const line of lines.slice(1, close)) {
    const colon = line.indexOf(':');
    if (colon < 0) {
      continue;
    }
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (BLOCK_SCALAR.test(value)) {
      throw new Error(`Frontmatter "${key}" must be on one line, not a folded or block value`);
    }
    values.set(key, unquote(value));
  }
  const name = values.get('name');
  const description = values.get('description');
  if (name === undefined || description === undefined) {
    throw new Error('Frontmatter needs "name" and "description"');
  }
  return { name, description, body: lines.slice(close + 1).join('\n').replace(/^(?:[ \t]*\n)+/u, '') };
}

export function renderSkillMarkdown(doc: Pick<SkillDocument, 'name' | 'description' | 'body'>): string {
  return `---\nname: ${doc.name}\ndescription: ${NEEDS_QUOTES.test(doc.description) ? `"${doc.description}"` : doc.description}\n---\n\n${doc.body}`;
}
