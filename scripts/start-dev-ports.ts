import net from 'node:net';

export function isPortInUse(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host, port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      resolve(false);
    });
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

const PORT_LISTEN_POLL_MS = 500;

/** Polls until something listens on `host:port`; false once `timeoutMs` passes without it. */
export async function waitForPortListening(host: string, port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await isPortInUse(host, port))) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, PORT_LISTEN_POLL_MS));
  }
  return true;
}
