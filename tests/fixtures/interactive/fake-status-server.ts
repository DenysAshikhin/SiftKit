// A stand-in status server: `/health` on argv[2] after an optional argv[3] delay; stops on IPC shutdown or disconnect.
import { createServer } from 'node:http';

import { ShutdownMessageSchema } from '../../../src/status-server/shutdown-message.ts';

const [portArg = '', delayArg = '0'] = process.argv.slice(2);
if (portArg === 'crash') process.exit(3);

process.stdout.write(`pid=${process.pid}\n`);
const server = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
    return;
  }
  response.writeHead(404);
  response.end();
});
setTimeout(() => { server.listen(Number(portArg), '127.0.0.1'); }, Number(delayArg));

process.on('message', (message) => {
  if (!ShutdownMessageSchema.safeParse(message).success) return;
  process.stdout.write('shutdown-received\n');
  process.exit(0);
});
process.on('disconnect', () => { process.exit(0); });
