import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { parseJsonValueText } from '../../src/lib/json.ts';
import { PromptReplay } from './replay.ts';

const [tokenizerPath, templatePath] = process.argv.slice(2);
if (!tokenizerPath || !templatePath || process.argv.length !== 4) {
  throw new Error('Usage: node bench/prompt-count/main.ts tokenizer.json chat_template.jinja < turns.jsonl');
}

const replay = new PromptReplay(readFileSync(tokenizerPath, 'utf8'), readFileSync(templatePath, 'utf8'));
let line = 0;
for await (const text of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  line++;
  try {
    const turn = parseJsonValueText(text);
    const result = await replay.check(turn);
    if (result.status !== 'parity') process.exitCode = 1;
    process.stdout.write(`${JSON.stringify({ line, ...result })}\n`);
  } catch {
    throw new Error(`Cannot replay turn at line ${line}. Check its JSON, fields and template.`);
  }
}
if (!line) throw new Error('No turns to replay.');
