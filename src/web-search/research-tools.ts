import { recordScreening } from './screening-log.ts';
import { parseJsonValueText } from '../lib/json.ts';
import { z } from '../lib/zod.ts';
import { buildPlannerJsonSchema } from '../planner-protocol/json-schema.ts';
import type { WebGatewayClient } from './gateway-client.ts';
import { screenedPageSchema, querySchema } from './gateway-contract.ts';

export const searchArgs = z.strictObject({ query: querySchema });
export const sourceLabel = z.string().regex(/^S[1-9][0-9]*$/u);
const openArgs = z.strictObject({ sourceId: sourceLabel });
export const pagesSchema = z.strictObject({ pages: z.array(screenedPageSchema).min(1) });
export const researchTools = [
  {
    type: 'function',
    resultSource: 'external',
    function: {
      name: 'web_search',
      description: 'Search public sources for one focused query.',
      parameters: buildPlannerJsonSchema(searchArgs),
    },
  },
  {
    type: 'function',
    resultSource: 'external',
    function: {
      name: 'web_open',
      description: 'Open a sourceId from this search, e.g. S1.',
      parameters: buildPlannerJsonSchema(openArgs),
    },
  },
] as const;

export class ResearchTools {
  private readonly client: WebGatewayClient;
  private readonly ids = new Map<string, string>();
  private serial = 0;
  private readonly pages = new Map<string, z.infer<typeof screenedPageSchema>>();

  constructor(client: WebGatewayClient) {
    this.client = client;
  }

  async execute(
    name: string,
    raw: string,
    audit: { operationId: string; toolCallId: string; innerCallId: string },
    signal?: AbortSignal,
  ) {
    const start = Date.now();
    const invalid = { content: 'Invalid research tool or arguments.', limited: false };
    let args;
    try {
      args = parseJsonValueText(raw);
    } catch {
      return invalid;
    }
    if (name === 'web_search') {
      const parsed = searchArgs.safeParse(args);
      if (!parsed.success) return invalid;
      const reply = await this.client.search(parsed.data.query, signal);
      recordScreening({
        ...audit,
        kind: 'search',
        status: reply.status,
        gatewayRequestId: reply.gatewayRequestId,
        elapsedMs: Date.now() - start,
        verdict: reply.ok ? 'pass' : reply.status === 503 ? 'unavailable' : 'failed',
        retryAfter: reply.retryAfter,
        sourceIds: reply.ok ? reply.data.results.map((item) => item.sourceId) : [],
        withheld: reply.ok ? reply.data.withheld : undefined,
      });
      if (!reply.ok) return { content: reply.message, limited: reply.status === 429 };
      const { results, withheld, notice } = reply.data;
      const visible = results.map(({ sourceId, ...metadata }) => {
        const known = Array.from(this.ids).find(([, id]) => id === sourceId);
        const label = known?.[0] ?? 'S' + ++this.serial;
        this.ids.set(label, sourceId);
        return { sourceId: label, ...metadata };
      });
      return { content: JSON.stringify({ results: visible, withheld, notice }), limited: false };
    }
    const parsed = openArgs.safeParse(args);
    if (name !== 'web_open' || !parsed.success) return invalid;
    const label = parsed.data.sourceId;
    const id = this.ids.get(label);
    if (!id) return { content: 'Unknown source. Use a sourceId returned by this search.', limited: false };
    const reply = await this.client.page(id, signal);
    recordScreening({
      ...audit,
      kind: 'page',
      status: reply.status,
      gatewayRequestId: reply.gatewayRequestId,
      elapsedMs: Date.now() - start,
      sourceIds: [id],
      retryAfter: reply.retryAfter,
      verdict: reply.ok ? 'pass' : reply.status === 503 ? 'unavailable' : reply.status === 422 ? 'blocked' : 'failed',
    });
    if (!reply.ok) {
      if (reply.status === 404) this.ids.delete(label);
      return { content: reply.message, limited: reply.status === 429 };
    }
    const page = reply.data;
    this.pages.set(label, page);
    return { content: JSON.stringify(page), limited: false };
  }

  openedIndex() {
    return Array.from(this.pages, ([sourceId, page]) => ({ sourceId, url: page.url }));
  }

  select(sourceIds: string[]) {
    const pages: z.infer<typeof pagesSchema>['pages'] = [];
    for (const id of sourceIds) {
      const page = this.pages.get(id);
      if (!page) return null;
      if (!pages.some((item) => item.url === page.url)) pages.push(page);
    }
    return { pages };
  }
}
