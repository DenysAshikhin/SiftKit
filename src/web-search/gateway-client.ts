import { request } from 'node:http';
import { parseJsonText } from '../lib/json.ts';
import { z } from '../lib/zod.ts';
import {
  errorResponseSchema,
  healthResponseSchema,
  pageErrors,
  screenedPageSchema,
  querySchema,
  rateLimited,
  scanResponseSchema,
  screenedSearchSchema,
  unavailable,
  webFailure,
} from './gateway-contract.ts';

export class WebGatewayClient {
  private readonly loopbackPort?: number;

  constructor(loopbackPort?: number) {
    this.loopbackPort = loopbackPort;
  }

  health(signal?: AbortSignal) {
    return this.send('/health', healthResponseSchema, signal);
  }

  search(query: string, signal?: AbortSignal) {
    return this.send('/search?' + new URLSearchParams({ q: querySchema.parse(query) }), screenedSearchSchema, signal);
  }

  page(source: string, signal?: AbortSignal) {
    return this.send('/page?' + new URLSearchParams({ source: z.uuid().parse(source) }), screenedPageSchema, signal);
  }

  scan(text: string, signal?: AbortSignal) {
    return this.send('/scan', scanResponseSchema, signal, JSON.stringify({ text }));
  }

  private async send<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal, body?: string) {
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(path === '/health' ? 3000 : 900_000);
    const info = { status: 0, gatewayRequestId: '', retryAfter: 0 };
    try {
      const raw = await new Promise<string>((resolve, reject) => {
        const req = request(
          {
            host: this.loopbackPort === undefined ? '10.0.0.18' : '127.0.0.1',
            port: this.loopbackPort ?? 8889,
            path,
            method: body === undefined ? 'GET' : 'POST',
            headers:
              body === undefined
                ? {}
                : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          },
          (res) => {
            info.status = res.statusCode ?? 0;
            const id = res.headers['x-request-id'];
            if (typeof id === 'string') info.gatewayRequestId = id.trim();
            const retry = z.coerce.number().int().nonnegative().safeParse(res.headers['retry-after']);
            if (retry.success) info.retryAfter = retry.data;
            res.setEncoding('utf8');
            let data = '';
            res.on('data', (chunk: string) => {
              data += chunk;
              if (data.length > 1_048_576) req.destroy(new Error('Oversized gateway reply'));
            });
            res.on('error', reject);
            res.on('end', () => resolve(data));
          },
        );
        req.on('error', reject);
        req.end(body);
      });
      signal?.throwIfAborted();
      if (!info.gatewayRequestId) throw new Error('Missing request ID');
      if (info.status === 200) return { ...info, ok: true as const, data: parseJsonText(raw, schema) };
      const { error } = parseJsonText(raw, errorResponseSchema);
      let message = webFailure;
      if (info.status === 503 && error === unavailable) message = unavailable;
      if (info.status === 429) message = rateLimited;
      if (path.startsWith('/page?')) {
        if (info.status === 404) message = 'This source is unknown or expired. Search again.';
        if (info.status === 422) message = pageErrors.parse(error);
      }
      return { ...info, ok: false as const, message };
    } catch {
      signal?.throwIfAborted();
      return { ...info, ok: false as const, message: webFailure };
    }
  }
}

export const webGateway = new WebGatewayClient();
