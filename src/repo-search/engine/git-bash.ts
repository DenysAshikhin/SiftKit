import fs from 'node:fs';
import path from 'node:path';

/** The shell agent commands run in, as prompts name it; `resolveGitBash` finds its executable. */
export const AGENT_SHELL = 'bash';

// Where Git for Windows keeps git.exe under its root; Git Bash itself puts `mingw64\bin` first on PATH.
const GIT_DIRECTORIES = ['mingw64\\bin', 'cmd', 'bin'];

function gitRoot(directory: string): string | null {
  const normalized = path.win32.normalize(directory).replace(/\\+$/u, '');
  const suffix = GIT_DIRECTORIES.find((name) => normalized.toLowerCase().endsWith(`\\${name}`));
  return suffix === undefined ? null : normalized.slice(0, -(suffix.length + 1));
}

/** Maps the first git.exe on PATH to `<root>\bin\bash.exe`; never the WSL launcher in System32. */
export function findGitBash(pathValue: string): string {
  // Windows allows an entry in quotes.
  for (const entry of pathValue.split(';').map((item) => item.replace(/^"(.*)"$/u, '$1'))) {
    if (entry === '' || !fs.existsSync(path.win32.join(entry, 'git.exe'))) {
      continue;
    }
    const root = gitRoot(entry);
    if (root === null) {
      throw new Error(`Git Bash not found: git.exe at ${entry} is not under a Git for Windows cmd or bin directory`);
    }
    const bash = path.win32.join(root, 'bin', 'bash.exe');
    if (!fs.existsSync(bash)) {
      throw new Error(`Git Bash not found: ${bash} does not exist`);
    }
    return bash;
  }
  throw new Error('Git Bash not found: git.exe is not on PATH');
}

let cachedBash: string | null = null;

export function resolveGitBash(): string {
  cachedBash ??= findGitBash(process.env.PATH ?? '');
  return cachedBash;
}
