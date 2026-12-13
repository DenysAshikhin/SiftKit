import { parseJsonValueText } from '../lib/json.ts';
import { isJsonObject, type JsonValue, type OptionalJsonValue } from '../lib/json-types.ts';
import { z } from '../lib/zod.ts';

const UNSPECIFIED = 'provider reported an unspecified stream error';
const MAX_DETAIL = 300;
const ProviderDiagnosticSchema = z.object({
  message: z.string(), code: z.string().nullable(), requestId: z.string().optional(),
  exception: z.string().optional(), source: z.string().optional(), cause: z.string().optional(),
});
export type ProviderDiagnostic = z.infer<typeof ProviderDiagnosticSchema>;
export type ProviderDiagnosticContext = { code: string; requestId?: string; instanceId?: string };

function identifier(value: OptionalJsonValue): string | undefined {
  return typeof value === 'string' && !/^(?:sk-|hf_)/iu.test(value) && /^[a-z0-9][\w.:-]{0,95}$/iu.test(value) ? value : undefined;
}

function location(value: OptionalJsonValue): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.replaceAll('\\', '/').split('/').at(-1);
  return identifier(name);
}

function safeText(value: OptionalJsonValue): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = value.trim().split(/[\r\n]/u, 1)[0] ?? '';
  if (!line || /^Traceback\b|^\s*File ["']|^\s*(?:\{|\[\s*["{])/iu.test(line)) return undefined;
  return line.slice(0, MAX_DETAIL * 4)
    .replace(/\p{Cc}/gu, ' ')
    .replace(/https?:\/\/\S+/giu, '[url]')
    .replace(/(["'])(?:[a-z]:[\\/]|\\\\|\/)[^"']*\1/giu, '[path]')
    .replace(/(?:[a-z]:[\\/]|\\\\|(?<!\w)\/)[^\s"']+/giu, '[path]')
    .replace(/\b(Bearer|Basic)\s+\S+/giu, '$1 [redacted]')
    .replace(/\b(authorization|proxy-authorization|api[-_ ]?key|(?:access[-_ ]?|refresh[-_ ]?)?token|secret|password|credential|cookie)(["']?\s*[:=]\s*).*/iu, '$1$2[redacted]')
    .replace(/\b(prompt|messages?|user[-_ ]?input|input|content)(["']?\s*[:=]\s*).*?(?=\s+[\w-]+\s*[:=]\s*\[redacted\]|$)/iu, '$1$2[redacted]')
    .replace(/\b(?:sk-|hf_)[\w-]{8,}/gu, '[redacted]')
    .slice(0, MAX_DETAIL).trim() || undefined;
}

// Use only the final exception and its innermost frame. Never relay source lines or locals.
function traceDetails(trace: string): Partial<ProviderDiagnostic> {
  const frame = [...trace.matchAll(/File\s+["']([^"'\r\n]+)["'],\s*line\s+(\d+)/gu)].at(-1);
  const tail = frame ? trace.slice(frame.index + frame[0].length) : trace;
  const last = tail.trimEnd().split(/\r?\n/u).reverse().find((line) => !/^\s*[|+\-\s]*$/u.test(line)) ?? '';
  const match = /(?:^|[\s|+])(?:\w+\.)*([A-Z]\w*):\s*(.*)$/u.exec(last);
  if (!match && !frame) return {};
  const source = frame && location(frame[1]);
  const cause = safeText(match?.[2]);
  return {
    ...(source && frame ? { source: source + ':' + frame[2] } : {}),
    ...(match ? { exception: match[1] } : {}),
    ...(cause ? { cause } : {}),
  };
}

export function readProviderDiagnostic(payload: JsonValue): ProviderDiagnostic {
  const outer = isJsonObject(payload) ? payload : {};
  const error = outer.error ?? payload;
  const fields = isJsonObject(error) ? error : {};
  const detail = Array.isArray(fields.detail) ? fields.detail[0] : fields.detail;
  const data = isJsonObject(detail) ? { ...fields, ...detail } : fields;
  const raw = typeof error === 'string' ? error : data.message ?? data.msg ?? detail;
  const trace = data.trace ?? data.traceback ?? data.stack ?? data.stack_trace;
  const embedded = typeof raw === 'string' && /Traceback \(most recent call last\)|File ["'].*["'], line \d+/u.test(raw);
  const lines = embedded ? raw : Array.isArray(trace) ? trace.filter((line) => typeof line === 'string').join('\n') : trace;
  const facts = typeof lines === 'string' ? traceDetails(lines) : {};
  const requestId = identifier(data.request_id ?? data.requestId) ?? identifier(outer.request_id);
  const exception = identifier(data.exception ?? data.error_type) ?? facts.exception;
  const source = location(data.source ?? data.location) ?? facts.source;
  const cause = safeText(data.cause ?? data.reason) ?? facts.cause;
  return ProviderDiagnosticSchema.parse({
    message: (!embedded && safeText(raw)) || exception || cause || UNSPECIFIED,
    code: identifier(data.code) ?? null,
    ...(requestId ? { requestId } : {}),
    ...(exception ? { exception } : {}),
    ...(source ? { source } : {}),
    ...(cause ? { cause } : {}),
  });
}

export function formatProviderDiagnostic(diagnostic: ProviderDiagnostic, context: ProviderDiagnosticContext): string {
  const code = identifier(diagnostic.code) ?? identifier(context.code) ?? 'provider_error';
  const requestId = identifier(diagnostic.requestId) ?? identifier(context.requestId);
  const instance = identifier(context.instanceId);
  const exception = identifier(diagnostic.exception);
  const source = location(diagnostic.source);
  const message = safeText(diagnostic.message) ?? UNSPECIFIED;
  const cause = safeText(diagnostic.cause);
  const fields = ['code=' + code];
  if (requestId) fields.push('request_id=' + requestId);
  if (instance) fields.push('instance=' + instance);
  if (exception && exception !== message) fields.push('exception=' + exception);
  if (source) fields.push('source=' + source);
  if (cause && cause !== message) fields.push('cause=' + cause);
  return message + ' (' + fields.join(', ') + ')';
}

export function formatProviderResponse(rawText: string, context: ProviderDiagnosticContext): string {
  let payload: JsonValue;
  try {
    payload = parseJsonValueText(rawText);
  } catch {
    payload = /^[\[{"<]/u.test(rawText.trim()) ? null : rawText;
  }
  return formatProviderDiagnostic(readProviderDiagnostic(payload), context);
}
