import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { UNFILTERED_CHECK_OUTPUT_RULE } from '../src/output-digest/types.ts';
import {
  commandNames, findPathsOutsideRepo, findRunScripts, findShellCommandProblem, findShellReadCommand, prepareValidationCommand,
  requiresManualReview, selectDisplayLines,
} from '../src/repo-search/engine/shell-command-policy.ts';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

function makeRoot(): string {
  const root = createManagedTempDir('siftkit-shell-policy-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  return root;
}

const run = (command: string) => ({ toolName: 'run' as const, args: { command } });

test('prepares only a terminal display filter around one validation command', () => {
  for (const [command, selection] of [
    ['npm test 2>&1 | tail -40', { kind: 'tail', count: 40 }],
    ['npm run lint | head -n 7', { kind: 'head', count: 7 }],
    ["npm run typecheck | sed -n '3,9p'", { kind: 'range', first: 3, last: 9 }],
    ['npm run check | tail -3', { kind: 'tail', count: 3 }],
    ['./node_modules/.bin/tsc --noEmit | head -5', { kind: 'head', count: 5 }],
    ['tsx ./src/test-runner/run-tests.ts | tail -2', { kind: 'tail', count: 2 }],
  ] as const) {
    assert.deepEqual(prepareValidationCommand(command), {
      ok: true,
      command: command.split(' | ')[0].replace(/\s+2>&1$/u, ''),
      selection,
    });
  }
  assert.deepEqual(prepareValidationCommand('npm test'), { ok: true, command: 'npm test', selection: null });
});

test('rejects ambiguous validation pipelines and shell actions', () => {
  for (const command of [
    'npm test | grep fail',
    'npm test | tail -n 5 | head -n 2',
    'npm test | tail --lines=5',
    'npm test | tail -n 0',
    'npm test | sed -n 3,9p extra',
    'npm test -- "$(echo field)" | head -4',
    'npm test -- hi # | tail -2',
    'npm test 2>&1 foo | tail -4',
    'npm test 3>&1 | tail -4',
    'pnpm run test > failed.log',
    'py -m mypy src | grep error',
    'npm test | tail -N 4',
    'npm test | sed -n 3,9P',
    'npm test -- ${name:-$(echo hi)} | head -3',
    'output=$(npm test | tail -5)',
  ]) {
    const prepared = prepareValidationCommand(command);
    assert.equal(prepared.ok, false, command);
  }
  assert.deepEqual(prepareValidationCommand('echo "npm test | grep fail"'), {
    ok: true,
    command: 'echo "npm test | grep fail"',
    selection: null,
  });
});

test('selects display lines with one-based inclusive line semantics', () => {
  const output = 'one\ntwo\nthree\nfour\nfive\n';
  assert.equal(selectDisplayLines(output, { kind: 'head', count: 2 }), 'one\ntwo\n');
  assert.equal(selectDisplayLines(output, { kind: 'tail', count: 2 }), 'four\nfive\n');
  assert.equal(selectDisplayLines(output, { kind: 'range', first: 2, last: 4 }), 'two\nthree\nfour\n');
  assert.equal(selectDisplayLines('one\ntwo', { kind: 'tail', count: 5 }), 'one\ntwo');
  assert.equal(selectDisplayLines('a\r\nb\rc\n\n', { kind: 'tail', count: 3 }), 'b\rc\n\n');
  assert.equal(selectDisplayLines('abc\n'.repeat(10000), { kind: 'range', first: 10000, last: 10001 }), 'abc\n');
});

// `escalate: true` is the agent asking a person instead of being refused; only a `run` call can ask.
test('requiresManualReview reads only the escalate flag on a run call', () => {
  assert.equal(requiresManualReview(run('npm test')), false);
  assert.equal(requiresManualReview({ toolName: 'run', args: { command: 'npm test', escalate: false } }), false);
  assert.equal(requiresManualReview({ toolName: 'run', args: { command: 'npm test', escalate: true } }), true);
  assert.equal(requiresManualReview({ toolName: 'run_check', args: { command: 'npm test', cwd: '.' } }), false);
});

// The flag moves who decides, never what the guard reports: the person must see the objection it raised.
test('the guard judgements ignore escalate so the person still sees the objection', () => {
  const root = makeRoot();
  const escalated = { toolName: 'run' as const, args: { command: 'ls $HOME', escalate: true } };
  assert.match(findShellCommandProblem(escalated, root) ?? '', /`\$HOME` is outside the repository root/u);
  assert.match(findShellReadCommand({ toolName: 'run', args: { command: 'cat a.ts', escalate: true } }) ?? '', /`cat` only reads/u);
});

test('a run command may not reach outside the repository root', () => {
  const root = makeRoot();
  const outside = path.dirname(root);
  for (const [command, named] of [
    ["cd 'C:\\Users\\someone\\repo'; npm test", 'C:\\Users\\someone\\repo'],
    [`echo x > '${path.join(outside, 'a.txt')}'`, path.join(outside, 'a.txt')],
    ['cat ../other/a.txt', '../other/a.txt'],
    ['cd ..; ls', '..'],
    ['cd src; cat ../../x.txt', '../../x.txt'],
    ['git -C ../other status', '../other'],
    ["ls '\\\\server\\share'", '\\\\server\\share'],
    ['cat ~/notes.txt', '~/'],
    ['cat "$USERPROFILE/notes.txt"', '$USERPROFILE'],
    ['node -e "require(\'C:/elsewhere/x.js\')"', 'C:/elsewhere/x.js'],
    ["echo 'a;b' && cd ../x", '../x'],
    ['cat /c/Users/x', '/c/Users/x'],
    ['ls $HOME', '$HOME'],
    ['ls ${TMPDIR}/x', '${TMPDIR}'],
    ['cp a /tmp/b', '/tmp'],
  ]) {
    const problem = findShellCommandProblem(run(command), root);
    assert.ok(problem !== null, command);
    assert.ok(problem.includes(`\`${named}\``), `${command}\n${problem}`);
    assert.ok(problem.includes(`outside the repository root ${root}`), problem);
  }
});

test('a run command inside the repository root is allowed', () => {
  const root = makeRoot();
  const posixRoot = root.replace(/^([A-Za-z]):/u, (_, drive: string) => `/${drive.toLowerCase()}`).replace(/\\/gu, '/');
  for (const command of [
    'cd .; npm test',
    'node ./src/test-runner/run-tests.ts orchestrator',
    `cat "${path.join(root, 'src', 'a.ts')}"`,
    `cd '${root}'; git status --short`,
    `cd ${posixRoot}/src; git status --short`,
    'cd src; cat ../package.json',
    'echo {1..3}',
    'git diff HEAD~1..HEAD --stat',
    'cd $PWD; git diff --stat',
    'echo "a\\"; cd ../x"',
    "awk '/re/' file.ts",
    "sed -n '/a/p' file.ts",
    'ls ./tmp scratch/tmp',
    'if true; then cd src; node ../package-probe.ts; fi',
    'FOO=1 cd src && cat ../package.json',
  ]) {
    assert.equal(findShellCommandProblem(run(command), root), null, command);
  }
});

test('a run cwd is resolved before command guards and script review', () => {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, 'packages', 'app'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages', 'app', 'package.json'), JSON.stringify({ scripts: { test: 'node app-test.js' } }));
  assert.equal(findShellCommandProblem({ toolName: 'run', args: { command: 'npm test', cwd: 'packages/app' } }, root), null);
  assert.deepEqual(findRunScripts('npm test', root, path.join(root, 'packages', 'app')).packageScripts,
    [{ name: 'test', command: 'node app-test.js' }]);

  const outside = path.dirname(root);
  fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
  const problem = findShellCommandProblem({ toolName: 'run', args: { command: 'npm test', cwd: 'escape' } }, root);
  assert.match(problem ?? '', /`escape` is outside the repository root/u);
});

test('a run_check cwd and command are judged from that cwd', () => {
  const root = makeRoot();
  assert.match(findShellCommandProblem({ toolName: 'run_check', args: { command: 'npm test', cwd: '..' } }, root) ?? '',
    /`\.\.` is outside the repository root/u);
  assert.equal(findShellCommandProblem({ toolName: 'run_check', args: { command: 'cat ../package.json', cwd: 'src' } }, root), null);
});

test('a test, build, lint, or typecheck command may not have its output cut', () => {
  const root = makeRoot();
  for (const [command, filter] of [
    ['npm run typecheck | grep error', 'grep'],
    ['npm test > out.txt', '>'],
    ['npm run lint 2>&1 | tee log.txt; tail -20 log.txt', 'tee'],
    ["cd .; npx vitest run dashboard 2>&1 | awk '/fail/'", 'awk'],
    ['out=$(npm test 2>&1 | tail -5)', 'tail'],
    ['for i in 1 2 3; do node --test tests/a.test.ts > /dev/null; done', '>'],
    ['./node_modules/.bin/tsc --noEmit | grep error', 'grep'],
    ['npm test > /dev/null', '>'],
    ['npm test &> log.txt', '&>'],
    ['sleep 5 & npm test | head', 'head'],
  ]) {
    const problem = findShellCommandProblem(run(command), root);
    assert.ok(problem !== null, command);
    assert.ok(problem.startsWith(`\`${filter}\` cuts the output of a test, build, lint, or typecheck command.`), `${command}\n${problem}`);
    assert.match(problem, /Run test, build, lint, and typecheck commands unfiltered/u);
    // Real case (run 560566c3): workers looped a suite through Out-Null and Select-String only to see whether it was flaky.
    assert.match(problem, /To repeat a check, run it again; each run gets its own digest./u);
  }
  for (const command of [
    'node ./src/test-runner/run-tests.ts orchestrator 2>&1 | tail -40',
    'python -m pytest | tail -5',
    'FOO=1 npm test | tail -5',
  ]) {
    assert.equal(findShellCommandProblem(run(command), root), null, command);
  }
  assert.equal(findShellCommandProblem({ toolName: 'run_check', args: { command: 'npm test | tail -5', cwd: '.' } }, root), null);
});

test('unfiltered checks and filtered non-check commands are allowed', () => {
  const root = makeRoot();
  for (const command of [
    'npm test 2>&1',
    'node ./src/test-runner/run-tests.ts orchestrator; echo "EXIT=$?"',
    'mkdir -p scratch > /dev/null; npm run lint',
    'git log --oneline | head -5',
    // Real case (run 560566c3): a file listing whose filter names a check tool runs no check.
    'ls -d eslint* | head',
    'rg -n eslint src | head -20',
    'grep -n jest package.json | head -3',
    'node ./src/test-runner/run-tests.ts --test-name-pattern "a > b | tail"',
  ]) {
    assert.equal(findShellCommandProblem(run(command), root), null, command);
  }
});

// Real case (run 560566c3): 10 of 17 workers filtered a check first; the rule sat mid-paragraph in the system prompt only.
test('the run and run_check tools state the unfiltered-check rule where the call is written', () => {
  for (const definition of resolveRepoSearchPlannerToolDefinitions(['run', 'run_check'])) {
    assert.ok(definition.function.description.includes(UNFILTERED_CHECK_OUTPUT_RULE), definition.function.description);
  }
});

test('an instruction naming an absolute path outside the repository is caught; paths inside it are not', () => {
  const root = makeRoot();
  const inside = path.join(root, 'src', 'b.ts');
  assert.deepEqual(findPathsOutsideRepo(`Repo: C:\\Users\\someone\\siftkit (Windows). Edit src/a.ts and ${inside}. Again: C:\\Users\\someone\\siftkit.`, root),
    ['C:\\Users\\someone\\siftkit']);
  assert.deepEqual(findPathsOutsideRepo(`Edit src/a.ts and ${inside}.`, root), []);
});

test('neither the orchestrator nor a worker may start siftkit from a command', () => {
  const root = makeRoot();
  for (const command of [
    'siftkit repo-search --prompt "find the router"',
    'npx siftkit summary --question q',
    'npx --yes siftkit status',
    'cmd /c siftkit repo-search --prompt x',
    'command siftkit.cmd repo-agent "fix it"',
    'cd src; siftkit.exe summary',
    'npm test 2>&1 | siftkit summary --question "pass?"',
    'echo $(siftkit repo-search q)',
    'echo `siftkit x`',
  ]) {
    for (const call of [run(command), { toolName: 'run_check' as const, args: { command, cwd: '.' } }]) {
      assert.match(findShellCommandProblem(call, root) ?? '', /may not run `siftkit`/u, `${call.toolName}: ${command}`);
    }
  }
  for (const command of [
    'git log --oneline --grep siftkit',
    'grep -rn siftkit src',
    'node ./src/test-runner/run-tests.ts siftkit-cli',
  ]) {
    assert.equal(findShellCommandProblem(run(command), root), null, command);
  }
});

test('a command that asks a service to start a process is refused; its harmless neighbours are not', () => {
  const root = makeRoot();
  for (const [command, named] of [
    ["wmic process call create 'ping x'", 'wmic process call create'],
    ["schtasks /create /tn t /tr 'ping x' /sc once /st 00:00", 'schtasks /create'],
    ['cmd /c schtasks.exe /Create /tn t', 'schtasks /create'],
    ['sc.exe create s binPath= x', 'sc create'],
    ['cmd /c sc create s binPath= x', 'sc create'],
    ['docker run -d redis', 'docker run -d'],
    ['docker run --rm -itd -p 80:80 redis', 'docker run -d'],
    ['docker container run --detach redis', 'docker run -d'],
    ['id=$(docker run -d redis)', 'docker run -d'],
    ['docker compose -f a.yml up -d', 'docker compose up -d'],
    ['docker-compose up --detach', 'docker compose up -d'],
  ] as const) {
    for (const call of [run(command), { toolName: 'run_check' as const, args: { command, cwd: '.' } }]) {
      assert.ok(findShellCommandProblem(call, root)?.startsWith(`\`${named}\` starts a process this run could not stop.`), `${call.toolName}: ${command}`);
    }
  }
  for (const command of [
    'schtasks /query', 'wmic process list', 'sc.exe query', "sc create.txt 'x'", "sc create 'x'", 'docker run --rm redis redis-cli ping',
    'docker compose up', 'docker ps', "git log --grep 'docker run -d'",
  ]) {
    assert.equal(findShellCommandProblem(run(command), root), null, command);
  }
});

test('a redirect to cmd\'s nul device is refused, since bash writes a file named nul; /dev/null and quoted text are not', () => {
  const root = makeRoot();
  for (const command of ['where cargo 2>nul || echo NO_CARGO', 'npm ci > NUL', 'git fetch &>nul', 'node a.js 2> nul; echo ok', 'echo x >>Nul:']) {
    for (const call of [run(command), { toolName: 'run_check' as const, args: { command, cwd: '.' } }]) {
      assert.match(findShellCommandProblem(call, root) ?? '', /writes a file named `nul`.*\/dev\/null/u, `${call.toolName}: ${command}`);
    }
  }
  for (const command of ['git fetch 2>/dev/null', 'echo "2>nul"', 'cat nul.txt > out.txt', 'node a.js > null-check.log']) {
    assert.equal(findShellCommandProblem(run(command), root), null, command);
  }
});

test('both shell tools point rejected reads to the structured options that cover them', () => {
  for (const [command, guidance] of [
    ['wc -l a.ts b.ts', /ls.*path.*array/u],
    ['ls tests | grep -i route', /ls.*glob/u],
    ['grep -An test src', /grep.*before.*after.*filesOnly/u],
    ['git status --short; git diff --stat', /git.*stat.*path/u],
  ] as const) {
    assert.match(findShellReadCommand(run(command)) ?? '', guidance);
    assert.match(findShellReadCommand({ toolName: 'run_check', args: { command, cwd: '.' } }) ?? '', guidance);
  }
});

test('tools other than run and run_check are not judged', () => {
  assert.equal(findShellCommandProblem({ toolName: 'read', args: { path: '../x.txt' } }, makeRoot()), null);
});

// Real case (run e85529c8): a 38-turn review read code through run_check with Select-String, Get-Content, and git show.
test('a run or run_check that only reads is named with the tool to use; one that executes, writes, or redirects is not', () => {
  for (const [command, named] of [
    ['cat src/a.ts', 'cat'],
    ['cat package.json | grep typecheck', 'cat'],
    ['grep -n foo src/*.ts | sort', 'grep'],
    ['git show HEAD:src/a.ts', 'git show'],
    ['git status --porcelain; git diff --stat', 'git status'],
    ['l=$(cat scratch/e2e.log); echo "$l"', 'cat'],
    ['cat a.txt | sort | uniq -c', 'cat'],
    ['test -f src/a.ts', 'test'],
    ['[ -f src/a.ts ]', '['],
    // An exit code, a merged error stream, or a wrapper changes nothing about what the call does.
    ['cat suite.txt; exit 0', 'cat'],
    ['cat src/a.ts 2>&1', 'cat'],
    ['command cat src/a.ts', 'cat'],
    ['env LC_ALL=C cat src/a.ts', 'cat'],
  ]) {
    const problem = findShellReadCommand(run(command)) ?? '';
    assert.ok(problem.startsWith(`\`${named}\` only reads: use your read, grep, find, ls, or git tool instead.`), `${command}\n${problem}`);
  }
  for (const command of ['npm test', 'node scratch/probe.ts', 'cat a.txt | node scratch/parse.ts', 'cat a.txt > b.txt', 'cat a > b',
    'git stash list', 'git commit -m x', 'rm scratch/x.txt', '"$BASH" --version', 'for i in 1 2 3; do echo $i; done', 'exit 1']) {
    assert.equal(findShellReadCommand(run(command)), null, command);
  }
  assert.ok((findShellReadCommand({ toolName: 'run_check', args: { command: 'git grep -n foo', cwd: '.' } }) ?? '').startsWith('`git grep` only reads'));
  assert.equal(findShellReadCommand({ toolName: 'read', args: { path: 'a.ts' } }), null);
});

// Real case (perf audit C4, re-confirmed live): a bare `echo done` changes nothing and no read tool emits arbitrary
// text, so refusing it as read-only was churn with no tool to switch to. Output-only commands are not reads.
test('output-only commands are not refused as read-only; a real read still is', () => {
  for (const command of ['echo done', "printf '%s\\n' x", 'true', 'npm test; echo done', 'echo start; node scratch/probe.ts']) {
    assert.equal(findShellReadCommand(run(command)), null, command);
  }
  const problem = findShellReadCommand(run('cat file')) ?? '';
  assert.ok(problem.startsWith('`cat` only reads: use your read, grep, find, ls, or git tool instead.'), problem);
});

// An echo is neither a read nor real work: one between or around reads must not let a pure read through `run`.
test('reads mixed with output-only commands are still refused, named by their first read', () => {
  for (const [command, named] of [
    ['cat a.ts; echo ---; cat b.ts', 'cat'],
    ['cat a.ts | echo', 'cat'],
    ['echo $(cat a.ts)', 'cat'],
    ['cat a.ts && echo ok', 'cat'],
    ['ls -R src; echo "=== tests"; ls tests', 'ls'],
    ['echo "--- log"; git log -5', 'git log'],
    ['cat a.ts; head -5 b.ts', 'cat'],
    // A reserved word that closes or opens a compound command is not a command.
    ['if true; then cat a.ts; fi', 'cat'],
    ['for f in a b; do cat $f; done', 'cat'],
  ]) {
    const problem = findShellReadCommand(run(command)) ?? '';
    assert.ok(problem.startsWith(`\`${named}\` only reads: use your read, grep, find, ls, or git tool instead.`), `${command}\n${problem}`);
  }
});

test('a script run through bash is listed with the files a command runs', () => {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'scripts', 'x.sh'), 'echo x\n', 'utf8');
  assert.deepEqual(findRunScripts('bash ./scripts/x.sh', root).files.map((file) => file.relativePath), ['scripts/x.sh']);
});

test('commandNames lists the commands a command line runs, past assignments and without path-like names', () => {
  assert.deepEqual(commandNames('FOO=1 npm test | tail -5; ./x.sh'), ['npm', 'tail']);
  assert.deepEqual(commandNames('timeout 10 npm test; cmd //c npm run lint; nohup /usr/bin/printf hi'), ['npm', 'npm']);
  assert.deepEqual(commandNames('if true; then npm test; fi; for f in a; do node x; done; case $x in esac'), ['true', 'npm', 'node']);
});

test('an absolute path after a wrapper is the command, so siftkit cannot hide behind one', () => {
  const root = makeRoot();
  const posixRoot = root.replace(/^([A-Za-z]):/u, (_, drive: string) => `/${drive.toLowerCase()}`).replace(/\\/gu, '/');
  assert.match(findShellCommandProblem(run(`env ${posixRoot}/bin/siftkit repo-search q`), root) ?? '', /may not run `siftkit`/u);
});
