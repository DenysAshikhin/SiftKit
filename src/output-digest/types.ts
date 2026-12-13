/** Every tool a parser recognises, in the order `digestToolOutput` runs them. */
export const DIGEST_TOOLS = ['node:test', 'vitest', 'jest', 'pytest', 'dotnet test', 'go test', 'cargo test',
  'tsc', 'mypy', 'pyright', 'msbuild', 'eslint'] as const;
export type DigestTool = (typeof DIGEST_TOOLS)[number];
/** The prompt rule every agent that runs checks gets: the digest sees full output before display selection. */
export const UNFILTERED_CHECK_OUTPUT_RULE = 'Run test, build, lint, and typecheck commands unfiltered so the digest captures their full output before display selection. A single terminal `| head -N`, `| head -n N`, `| tail -N`, `| tail -n N`, or numeric `| sed -n \'A,Bp\'` is allowed; other pipelines, actions, substitutions, and redirections are rejected. To repeat a check, run it again; each run gets its own digest.';
export type DigestCount = { label: string; value: number };
/** One failing test or error diagnostic; `location` is `path:line[:col]` as the tool prints the path. */
export type DigestFailure = { name: string; location: string | null; message: string[] };
export type ToolDigest = { tool: DigestTool; counts: DigestCount[]; failed: boolean; failures: DigestFailure[] };
