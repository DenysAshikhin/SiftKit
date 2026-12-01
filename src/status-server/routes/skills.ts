import type { IncomingMessage, ServerResponse } from 'node:http';
import { SkillDocumentSchema, SkillImportRequestSchema } from '@siftkit/contracts';
import { toError } from '../../lib/errors.ts';
import type { z } from '../../lib/zod.ts';
import { SkillError, SkillStore, getSkillsRoot } from '../../skills/skill-store.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { RouteDefinition, RouteEndpoint, RouteMatch } from '../route-table.ts';
import type { ServerContext } from '../server-types.ts';

const SKILL_PATH = /^\/dashboard\/skills\/([^/]+)$/u;

/** Sends a SkillError with its status; anything else reaches the 500 boundary. */
function sendSkillError(res: ServerResponse, error: Error): void {
  if (!(error instanceof SkillError)) throw error;
  sendJson(res, error.status, { error: error.message });
}

function sendInvalidBody(res: ServerResponse, error: z.ZodError): void {
  sendJson(res, 400, { error: error.issues.map((issue) => issue.message).join('; ') });
}

/** Decodes the name from the URL; a malformed escape names no skill, so it is a 404. */
function readSkillName(res: ServerResponse, match: RouteMatch): string | null {
  const raw = match.captures[0] ?? '';
  try {
    return decodeURIComponent(raw);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    sendJson(res, 404, { error: `Unknown skill /${raw}` });
    return null;
  }
}

class SkillListEndpoint implements RouteEndpoint {
  handle(_ctx: ServerContext, _req: IncomingMessage, res: ServerResponse): void {
    try {
      sendJson(res, 200, new SkillStore(getSkillsRoot()).list());
    } catch (error) {
      sendSkillError(res, toError(error));
    }
  }
}

class SkillReadEndpoint implements RouteEndpoint {
  handle(_ctx: ServerContext, _req: IncomingMessage, res: ServerResponse, match: RouteMatch): void {
    const name = readSkillName(res, match);
    if (name === null) return;
    try {
      sendJson(res, 200, new SkillStore(getSkillsRoot()).read(name));
    } catch (error) {
      sendSkillError(res, toError(error));
    }
  }
}

class SkillImportEndpoint implements RouteEndpoint {
  async handle(_ctx: ServerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req, res);
    if (body === null) return;
    const request = SkillImportRequestSchema.safeParse(body);
    if (!request.success) { sendInvalidBody(res, request.error); return; }
    try {
      sendJson(res, 201, new SkillStore(getSkillsRoot()).importFiles(request.data));
    } catch (error) {
      sendSkillError(res, toError(error));
    }
  }
}

class SkillUpdateEndpoint implements RouteEndpoint {
  async handle(_ctx: ServerContext, req: IncomingMessage, res: ServerResponse, match: RouteMatch): Promise<void> {
    const name = readSkillName(res, match);
    if (name === null) return;
    const body = await readJsonBody(req, res);
    if (body === null) return;
    const doc = SkillDocumentSchema.safeParse(body);
    if (!doc.success) { sendInvalidBody(res, doc.error); return; }
    try {
      sendJson(res, 200, new SkillStore(getSkillsRoot()).update(name, doc.data));
    } catch (error) {
      sendSkillError(res, toError(error));
    }
  }
}

class SkillDeleteEndpoint implements RouteEndpoint {
  handle(_ctx: ServerContext, _req: IncomingMessage, res: ServerResponse, match: RouteMatch): void {
    const name = readSkillName(res, match);
    if (name === null) return;
    try {
      new SkillStore(getSkillsRoot()).delete(name);
      sendJson(res, 200, { ok: true });
    } catch (error) {
      sendSkillError(res, toError(error));
    }
  }
}

export const SKILL_ROUTES = [
  { method: 'GET', path: '/dashboard/skills', endpoint: new SkillListEndpoint() },
  { method: 'POST', path: '/dashboard/skills/import', endpoint: new SkillImportEndpoint() },
  { method: 'GET', path: SKILL_PATH, endpoint: new SkillReadEndpoint() },
  { method: 'PUT', path: SKILL_PATH, endpoint: new SkillUpdateEndpoint() },
  { method: 'DELETE', path: SKILL_PATH, endpoint: new SkillDeleteEndpoint() },
] satisfies readonly RouteDefinition[];
