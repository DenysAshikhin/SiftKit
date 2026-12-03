import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { bindShutdownTriggers, type ShutdownSignal } from '../../scripts/start-dev-process.ts';

test('bindShutdownTriggers maps signals, IPC shutdown and disconnect to shutdown calls', () => {
  const source = new EventEmitter();
  const signals: ShutdownSignal[] = [];
  bindShutdownTriggers(source, { shutdown: async (signal) => { signals.push(signal); } });

  source.emit('SIGINT');
  source.emit('SIGTERM');
  source.emit('SIGHUP');
  source.emit('message', { type: 'shutdown' });
  source.emit('message', { type: 'other' });
  source.emit('disconnect');

  assert.deepEqual(signals, ['SIGINT', 'SIGTERM', 'SIGTERM', 'SIGTERM', 'SIGTERM']);
});
