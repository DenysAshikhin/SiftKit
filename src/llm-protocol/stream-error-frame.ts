import type { JsonObject } from './types.ts';
import { readProviderDiagnostic, type ProviderDiagnostic } from './provider-diagnostic.ts';

export type StreamErrorFrame = ProviderDiagnostic;

/** Some providers send error: null on ordinary deltas. Only a populated error terminates the stream. */
export function readStreamErrorFrame(packet: JsonObject): StreamErrorFrame | null {
  return packet.error === undefined || packet.error === null ? null : readProviderDiagnostic(packet);
}
