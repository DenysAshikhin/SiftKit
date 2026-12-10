import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { GMAIL_API_ROOT } from '../src/gmail/client.ts';

/**
 * "Read-only" is only worth anything while it is mechanically true, so this suite reads every
 * `.ts` file under `src/gmail` and fails on:
 *
 * 1. any HTTP method literal other than `GET`;
 * 2. any `googleapis.com/auth/gmail.` scope literal other than `gmail.readonly`;
 * 3. any Gmail write path segment: `:send`, `:modify`, `:trash`, `:batchModify`, `:delete`,
 *    `:import`, `/drafts`, `/history`.
 *
 * Rule 1 has exactly one honest exception, and it is the exception the module already needs: OAuth's
 * token exchange is a documented form POST, so a non-GET literal is allowed only where the *same
 * statement's* URL is Google's OAuth token endpoint (`TOKEN_ENDPOINT` in `src/gmail/oauth.ts`). That
 * endpoint is `oauth2.googleapis.com/token` and can never be the Gmail API, so the exception cannot
 * smuggle a write through — a non-GET whose statement references the Gmail API root is still a
 * violation, and the fake-source tests below pin both sides of that line.
 */

const GMAIL_DIRECTORY = fileURLToPath(new URL('../src/gmail', import.meta.url));
const REPO_ROOT = path.resolve(GMAIL_DIRECTORY, '..', '..');

/** One line the guard objected to, named the way a reviewer has to act on it: `file:line` and why. */
type Violation = { file: string; line: number; rule: string; source: string };

const HTTP_METHOD_LITERAL = /['"`](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)['"`]/gu;
const GMAIL_SCOPE_LITERAL = /googleapis\.com\/auth\/gmail\.([A-Za-z0-9_.-]*)/gu;
const GMAIL_WRITE_PATH = /:batchModify\b|:send\b|:modify\b|:trash\b|:delete\b|:import\b|\/drafts\b|\/history\b/gu;
const OAUTH_TOKEN_ENDPOINT = 'TOKEN_ENDPOINT';
/** Anything that makes a statement a Gmail API call rather than an OAuth one. */
const GMAIL_API_MARKERS = ['GMAIL_API_ROOT', 'gmail.googleapis.com'];

/** The allowance behind rule 1: a POST aimed at Google's token endpoint, and nothing else. */
function isTokenEndpointRequest(statement: string): boolean {
  return statement.includes(OAUTH_TOKEN_ENDPOINT)
    && !GMAIL_API_MARKERS.some((marker) => statement.includes(marker));
}

function bracketDelta(line: string): number {
  let delta = 0;
  for (const character of line) {
    if (character === '(' || character === '[' || character === '{') {
      delta += 1;
    } else if (character === ')' || character === ']' || character === '}') {
      delta -= 1;
    }
  }
  return delta;
}

type Statement = { startLine: number; endLine: number; text: string };

/**
 * Lines grouped into the statement that opens at bracket depth 0 and ends when the brackets balance,
 * because "the same statement's URL" is what decides rule 1's one exception: the `method` literal and
 * the endpoint it is aimed at sit on different lines of one call.
 */
function statementsOf(lines: readonly string[]): Statement[] {
  const statements: Statement[] = [];
  let parts: string[] = [];
  let startLine = 0;
  let depth = 0;
  for (const [index, line] of lines.entries()) {
    if (parts.length === 0) {
      if (line.trim() === '') {
        continue;
      }
      startLine = index + 1;
    }
    parts.push(line);
    depth += bracketDelta(line);
    if (depth > 0) {
      continue;
    }
    statements.push({ startLine, endLine: index + 1, text: parts.join('\n') });
    parts = [];
    depth = 0;
  }
  if (parts.length > 0) {
    statements.push({ startLine, endLine: lines.length, text: parts.join('\n') });
  }
  return statements;
}

/** Every rule, applied to one source string. Exported to this file only: `src/` must not know about it. */
function findViolations(fileName: string, source: string): Violation[] {
  const lines = source.split(/\r?\n/u);
  const statements = statementsOf(lines);
  const violations: Violation[] = [];
  const report = (lineNumber: number, rule: string): void => {
    violations.push({ file: fileName, line: lineNumber, rule, source: lines[lineNumber - 1]?.trim() ?? '' });
  };

  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1;
    const statement = statements.find(
      (candidate) => lineNumber >= candidate.startLine && lineNumber <= candidate.endLine,
    )?.text ?? line;

    for (const match of line.matchAll(HTTP_METHOD_LITERAL)) {
      const method = match[1] ?? '';
      if (method === 'GET' || isTokenEndpointRequest(statement)) {
        continue;
      }
      report(lineNumber, `${method} is not GET: the Gmail API is read from with GET alone`);
    }
    for (const match of line.matchAll(GMAIL_SCOPE_LITERAL)) {
      const scope = match[1] ?? '';
      if (scope === 'readonly') {
        continue;
      }
      report(lineNumber, `scope "gmail.${scope}" is not the read-only scope`);
    }
    for (const match of line.matchAll(GMAIL_WRITE_PATH)) {
      report(lineNumber, `"${match[0]}" is a Gmail write path`);
    }
  }
  return violations;
}

function listTypeScriptFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    return entry.isDirectory() ? listTypeScriptFiles(entryPath) : entry.name.endsWith('.ts') ? [entryPath] : [];
  }).sort();
}

const describeViolation = (violation: Violation): string =>
  `${violation.file}:${String(violation.line)} — ${violation.rule} — ${violation.source}`;

test('the whole src/gmail tree is GET-only, gmail.readonly-scoped and free of Gmail write paths', () => {
  const files = listTypeScriptFiles(GMAIL_DIRECTORY);
  // A guard that walked nothing would pass, so the tree it actually covered is part of the assertion.
  assert.deepEqual(
    files.map((file) => path.basename(file)).filter((name) => name === 'client.ts' || name === 'oauth.ts'),
    ['client.ts', 'oauth.ts'],
    `the guard walked ${files.map((file) => path.basename(file)).join(', ')}`,
  );
  const violations = files.flatMap((file) => findViolations(path.relative(REPO_ROOT, file), fs.readFileSync(file, 'utf8')));
  assert.deepEqual(violations.map(describeViolation), []);
});

test('the guard names file and line for a non-GET request to the Gmail API', () => {
  const fake = [
    'export async function discard(http: HttpClient, id: string): Promise<void> {',
    `  await http.fetch(\`${GMAIL_API_ROOT}/messages/\${id}\`, {`,
    '    method: \'DELETE\',',
    '  });',
    '}',
  ].join('\n');
  const violations = findViolations('fake-gmail-write.ts', fake);
  assert.equal(violations.length, 1, violations.map(describeViolation).join('\n'));
  assert.deepEqual(
    [violations[0].file, violations[0].line, violations[0].source],
    ['fake-gmail-write.ts', 3, 'method: \'DELETE\','],
  );
  assert.match(violations[0].rule, /DELETE is not GET/u);
});

test('the guard lets the OAuth token endpoint POST through, and only that', () => {
  const fake = [
    'const TOKEN_ENDPOINT = \'https://oauth2.googleapis.com/token\';',
    'async function requestToken(http: HttpClient, fields: string): Promise<void> {',
    '  await http.fetch(TOKEN_ENDPOINT, {',
    '    method: \'POST\',',
    '    headers: { Accept: \'application/json\' },',
    '    body: fields,',
    '  });',
    '}',
  ].join('\n');
  assert.deepEqual(findViolations('fake-oauth-transport.ts', fake), []);

  // The same POST aimed at the Gmail API instead is exactly what the exception must not excuse.
  const smuggled = fake.replace('http.fetch(TOKEN_ENDPOINT, {', `http.fetch(\`${GMAIL_API_ROOT}/messages\`, {`);
  const violations = findViolations('fake-smuggled-post.ts', smuggled);
  assert.equal(violations.length, 1, violations.map(describeViolation).join('\n'));
  assert.equal(violations[0].line, 4);
});

test('the guard reports any Gmail scope other than gmail.readonly', () => {
  const fake = [
    'export const GMAIL_SCOPE = \'https://www.googleapis.com/auth/gmail.readonly\';',
    'export const BROADER = \'https://www.googleapis.com/auth/gmail.modify\';',
    'export const WIDER_STILL = \'https://www.googleapis.com/auth/gmail.send\';',
  ].join('\n');
  const violations = findViolations('fake-scopes.ts', fake);
  assert.deepEqual(violations.map((violation) => [violation.line, violation.rule]), [
    [2, 'scope "gmail.modify" is not the read-only scope'],
    [3, 'scope "gmail.send" is not the read-only scope'],
  ]);
});

test('the guard reports every Gmail write path segment it is given', () => {
  const fake = [
    `const send = \`${GMAIL_API_ROOT}/messages:send\`;`,
    `const modify = \`${GMAIL_API_ROOT}/messages/1:modify\`;`,
    `const trash = \`${GMAIL_API_ROOT}/messages/1:trash\`;`,
    `const batch = \`${GMAIL_API_ROOT}/messages:batchModify\`;`,
    `const remove = \`${GMAIL_API_ROOT}/messages/1:delete\`;`,
    `const ingest = \`${GMAIL_API_ROOT}/messages:import\`;`,
    `const drafts = \`${GMAIL_API_ROOT}/drafts\`;`,
    `const changes = \`${GMAIL_API_ROOT}/history\`;`,
  ].join('\n');
  const violations = findViolations('fake-write-paths.ts', fake);
  assert.deepEqual(violations.map((violation) => violation.line), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.match(violations[0].rule, /:send/u);
  assert.match(violations[5].rule, /:import/u);
  assert.match(violations[6].rule, /\/drafts/u);
  assert.match(violations[7].rule, /\/history/u);

  // The three read endpoints the client is built from stay clean.
  assert.deepEqual(findViolations('fake-read-paths.ts', [
    `const list = \`${GMAIL_API_ROOT}/messages\`;`,
    `const one = \`${GMAIL_API_ROOT}/messages/\${id}?format=full\`;`,
    `const labels = \`${GMAIL_API_ROOT}/labels\`;`,
  ].join('\n')), []);
});
