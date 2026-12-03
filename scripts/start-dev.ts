import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { httpClient } from '../src/lib/http-client.ts';
import { raiseOwnPriority } from '../src/lib/process-priority.ts';
import {
  AssistantShellConfigSchema,
  decideAssistantShellAction,
  getAssistantShellPath,
  stageAssistantShell,
} from './start-dev-assistant-shell.ts';
import { resolveDashboardLaunch } from './start-dev-dashboard.ts';
import { isBackendReadyStatusCode } from './start-dev-health.ts';
import { isPortInUse, waitForPortListening } from './start-dev-ports.ts';
import { stopChildProcessTree, stopStatusChild } from '../src/lib/child-process-stop.ts';
import { buildStartupPortChecks, getStatusServerPort } from '../src/lib/dev-ports.ts';
import { getStatusServerConnectHost } from '../src/lib/status-host.ts';
import { bindShutdownTriggers, raiseChildTreePriority } from './start-dev-process.ts';

type SpawnOptions = { cwd?: string; env?: NodeJS.ProcessEnv; ipc?: boolean };

function startProcess(command: string, args: string[], options: SpawnOptions = {}): ChildProcess {
  // On Windows, .cmd/.bat files can't be spawned directly without a shell. Avoid
  // `shell: true` (which triggers Node DEP0190) by wrapping with `cmd.exe /d /s /c`.
  const isWindowsCmd = process.platform === 'win32' && /\.(cmd|bat)$/iu.test(command);
  const spawnCommand = isWindowsCmd ? 'cmd.exe' : command;
  const spawnArgs = isWindowsCmd ? ['/d', '/s', '/c', command, ...args] : args;
  const child = spawn(spawnCommand, spawnArgs, {
    stdio: options.ipc ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env,
    windowsHide: true,
  });
  child.on('error', (error: Error) => {
    process.stderr.write(`[start-dev] Failed to start ${command}: ${error.message}\n`);
  });
  return child;
}

const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const useStableStatus = process.argv.includes('--stable');
// Spawned directly, not through npm, so the IPC shutdown message reaches it.
const statusEntry = useStableStatus
  ? path.join(import.meta.dirname, '..', 'src', 'status-server', 'main.ts')
  : path.join(import.meta.dirname, 'start-dev-status.ts');
const ASSISTANT_SHELL_WATCH_INTERVAL_MS = 5000;
const DASHBOARD_LISTEN_TIMEOUT_MS = 60_000;
let statusProcess: ChildProcess | null = null;
let dashboardProcess: ChildProcess | null = null;
let assistantShellProcess: ChildProcess | null = null;
let assistantShellWatcher: NodeJS.Timeout | null = null;
let previousAssistantEnabled: boolean | null = null;
let reuseExistingDashboard = false;

let shuttingDown = false;
async function shutdown(signalName: 'SIGINT' | 'SIGTERM'): Promise<void> {
  if (shuttingDown) {
    // A second Ctrl-C stops waiting for the graceful shutdown.
    if (signalName === 'SIGINT') {
      await Promise.all([statusProcess, dashboardProcess, assistantShellProcess].map((child) => stopChildProcessTree(child)));
      process.exit(130);
    }
    return;
  }
  shuttingDown = true;
  if (assistantShellWatcher !== null) {
    clearInterval(assistantShellWatcher);
  }
  await Promise.all([dashboardProcess, assistantShellProcess].map((child) => stopChildProcessTree(child)));
  if (statusProcess !== null) await stopStatusChild(statusProcess, signalName);
  process.exit(signalName === 'SIGINT' ? 130 : 0);
}

function waitForBackendReady(options: { timeoutMs?: number; pollMs?: number } = {}): Promise<boolean> {
  const host = getStatusServerConnectHost();
  const port = getStatusServerPort(process.env);
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 30000;
  const pollMs = Number.isFinite(Number(options.pollMs)) ? Number(options.pollMs) : 400;
  const deadline = Date.now() + timeoutMs;
  const healthUrl = `http://${host}:${port}/health`;
  return new Promise<boolean>((resolve) => {
    const poll = async (): Promise<void> => {
      if (shuttingDown) {
        resolve(false);
        return;
      }
      try {
        const response = await httpClient.requestText({ url: healthUrl, timeoutMs: 1200 });
        if (isBackendReadyStatusCode(response.statusCode)) {
          resolve(true);
          return;
        }
      } catch {
        // Keep polling until the startup deadline.
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      setTimeout(() => {
        void poll();
      }, pollMs);
    };
    void poll();
  });
}

function isAssistantShellRunning(): boolean {
  return assistantShellProcess !== null
    && assistantShellProcess.exitCode === null
    && !assistantShellProcess.killed;
}

async function syncAssistantShell(): Promise<void> {
  const host = getStatusServerConnectHost();
  const port = getStatusServerPort(process.env);
  let currentEnabled: boolean;
  try {
    const config = await httpClient.requestJson(
      { url: `http://${host}:${port}/config?skip_ready=1`, method: 'GET', timeoutMs: 5000 },
      AssistantShellConfigSchema,
    );
    currentEnabled = config.Assistant.Enabled;
  } catch {
    // Server restarting or unreachable; keep the last observed switch state.
    return;
  }
  const action = decideAssistantShellAction(previousAssistantEnabled, currentEnabled, isAssistantShellRunning());
  previousAssistantEnabled = currentEnabled;
  if (action === 'start') {
    const shellPath = getAssistantShellPath(process.cwd());
    if (!existsSync(shellPath)) {
      process.stderr.write(
        `[start-dev] Assistant is enabled but the desktop shell is missing at ${shellPath}. `
        + 'Run npm run desktop:build, then toggle the assistant off and on again.\n'
      );
      return;
    }
    let runPath: string;
    try {
      runPath = stageAssistantShell(process.cwd());
    } catch (error) {
      // A shell left running from an earlier stack holds the staged copy.
      process.stderr.write(`[start-dev] Could not stage the desktop shell: ${error instanceof Error ? error.message : String(error)}. `
        + 'Quit the running SiftKit Assistant, then toggle the assistant off and on again.\n');
      return;
    }
    process.stdout.write('[start-dev] Assistant enabled; starting the desktop shell.\n');
    assistantShellProcess = startProcess(runPath, []);
    await raiseChildTreePriority(assistantShellProcess, 'desktop shell');
  } else if (action === 'stop') {
    process.stdout.write('[start-dev] Assistant disabled; stopping the desktop shell.\n');
    await stopChildProcessTree(assistantShellProcess);
    assistantShellProcess = null;
  }
}

raiseOwnPriority();
void (async () => {
  const dashboardLaunch = resolveDashboardLaunch(useStableStatus, process.cwd());
  if (dashboardLaunch.kind === 'missing_build') {
    process.stderr.write(`[start-dev] Stable mode serves the built dashboard, but ${dashboardLaunch.indexPath} is missing. Run npm run build first.
`);
    process.exit(1);
    return;
  }
  const portChecks = buildStartupPortChecks(process.env);
  for (const portCheck of [portChecks.status, portChecks.dashboard]) {
    if (await isPortInUse(portCheck.host, portCheck.port)) {
      if (portCheck.fatalIfInUse) {
        process.stderr.write(
          `[start-dev] Refusing to start because ${portCheck.name} port ${portCheck.host}:${portCheck.port} is already in use. `
          + 'Stop the existing process, then run npm start again.\n'
        );
        process.exit(1);
        return;
      }
      if (portCheck === portChecks.dashboard) {
        reuseExistingDashboard = true;
        process.stderr.write(
          `[start-dev] Dashboard port ${portCheck.host}:${portCheck.port} is already in use; reusing the existing dashboard.\n`
        );
      }
    }
  }

  // Each status entry point raises its own priority
  statusProcess = startProcess(process.execPath, [statusEntry], { ipc: true });
  statusProcess.on('exit', (code) => {
    if (!shuttingDown) {
      process.stderr.write(`[start-dev] Status server exited with code ${code ?? 0}; stopping dashboard.\n`);
      void shutdown('SIGTERM');
    }
  });

  const ready = await waitForBackendReady({ timeoutMs: 45000, pollMs: 500 });
  if (!ready) {
    process.stderr.write('[start-dev] Backend health was not reachable in time; starting dashboard anyway.\n');
  }
  if (shuttingDown) {
    return;
  }
  void syncAssistantShell();
  assistantShellWatcher = setInterval(() => {
    if (!shuttingDown) {
      void syncAssistantShell();
    }
  }, ASSISTANT_SHELL_WATCH_INTERVAL_MS);
  if (reuseExistingDashboard) {
    return;
  }
  const dashboard = startProcess(npmCommand, ['run', dashboardLaunch.script]);
  dashboardProcess = dashboard;
  const { host: dashboardHost, port: dashboardPort } = portChecks.dashboard;
  void waitForPortListening(dashboardHost, dashboardPort, DASHBOARD_LISTEN_TIMEOUT_MS).then((listening) => {
    // Once it listens, npm, Vite and esbuild are all running and are swept together
    if (listening) void raiseChildTreePriority(dashboard, 'dashboard');
    else process.stderr.write(`[start-dev] The dashboard never listened on ${dashboardHost}:${dashboardPort}; its priority was not raised.\n`);
  });
  dashboardProcess.on('exit', (code) => {
    if (!shuttingDown) {
      process.stderr.write(`[start-dev] Dashboard exited with code ${code ?? 0}; stopping status server.\n`);
      void shutdown('SIGTERM');
    }
  });
})();

bindShutdownTriggers(process, { shutdown });
