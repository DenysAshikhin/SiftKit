import fs from 'node:fs';
import path from 'node:path';

import { parseJsonValueText } from './json.ts';
import { getStatusServerConnectHost } from './status-host.ts';
import { z } from './zod.ts';

export type StartupPortCheck = {
  name: string;
  host: string;
  port: number;
  fatalIfInUse: boolean;
};

const DashboardPackageSchema = z.object({
  scripts: z.object({ dev: z.string().optional() }).optional(),
});

function parsePositivePort(rawValue: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(rawValue || String(fallback), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseCliValue(command: string, optionName: string): string | null {
  const escapedOptionName = optionName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const match = new RegExp(`(?:^|\\s)--${escapedOptionName}\\s+([^\\s]+)`, 'u').exec(command);
  return match ? match[1] : null;
}

function readDashboardDevScript(dashboardPackageJsonPath: string): string {
  const rawPackage = fs.readFileSync(dashboardPackageJsonPath, 'utf8');
  const parsedPackage = DashboardPackageSchema.parse(parseJsonValueText(rawPackage));
  return parsedPackage.scripts?.dev || '';
}

/** Single source for the status server port shared by port preflight, health, and config polls. */
export function getStatusServerPort(env: NodeJS.ProcessEnv): number {
  return parsePositivePort(env.SIFTKIT_STATUS_PORT, 4765);
}

export function buildStartupPortChecks(
  env: NodeJS.ProcessEnv,
  dashboardPackageJsonPath = path.resolve(process.cwd(), 'dashboard', 'package.json'),
): { status: StartupPortCheck; dashboard: StartupPortCheck } {
  const dashboardDevScript = readDashboardDevScript(dashboardPackageJsonPath);
  return {
    status: {
      name: 'status server',
      host: getStatusServerConnectHost(env),
      port: getStatusServerPort(env),
      fatalIfInUse: true,
    },
    dashboard: {
      name: 'dashboard',
      host: parseCliValue(dashboardDevScript, 'host') || '127.0.0.1',
      port: parsePositivePort(parseCliValue(dashboardDevScript, 'port') || undefined, 6876),
      fatalIfInUse: false,
    },
  };
}
