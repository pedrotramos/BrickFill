import { readAppSchema } from '../app-config';
import { createAuthz, installAuthz } from '../authz';
import type { Queryable } from '../lakebase-lock';
import { setupAuditRoutes } from '../routes/audit-routes';

/** TEST ONLY: mounts the audit routes on a recording app and calls them like Express would. */

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void> | void;

export interface Reply {
  status: number;
  body?: { code?: string; error?: string; events?: Record<string, unknown>[]; nextCursor?: string | null };
  headers: Record<string, string>;
  text: string;
  ended: boolean;
}

export const ADMIN_HEADERS = { 'x-forwarded-email': 'Ana.Admin@Example.com', 'x-forwarded-user': '1' };
export const REVIEWER_HEADERS = { 'x-forwarded-email': 'rita@example.com', 'x-forwarded-user': '2' };

export function mountAuditRoutes(db: Queryable, env: NodeJS.ProcessEnv = {}) {
  const routes = new Map<string, Handler[]>();
  // the export route is behind requireCapability('audit.export'): give it the real role service on the same database
  installAuthz(createAuthz({ db, schema: readAppSchema(env).sql, env }));
  setupAuditRoutes(
    {
      lakebase: db,
      server: {
        extend(fn) {
          fn({ get: (path: string, ...handlers: Handler[]) => void routes.set(path, handlers) } as never);
        },
      },
    },
    env
  );
  return async (
    path: string,
    query: Record<string, unknown> = {},
    headers: Record<string, string> = REVIEWER_HEADERS
  ): Promise<Reply> => {
    const reply: Reply = { status: 200, headers: {}, text: '', ended: false };
    const locals: Record<string, unknown> = {};
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const res = {
      locals,
      headersSent: false,
      status(code: number) {
        reply.status = code;
        return res;
      },
      json(body: Reply['body']) {
        reply.body = body;
        res.headersSent = true;
        reply.ended = true;
      },
      setHeader(name: string, value: string) {
        reply.headers[name.toLowerCase()] = value;
      },
      write(chunk: string) {
        res.headersSent = true;
        reply.text += chunk;
        return true;
      },
      end() {
        reply.ended = true;
      },
      destroy() {
        reply.ended = true;
      },
      once() {
        return res;
      },
    };
    const handlers = routes.get(path);
    if (!handlers) throw new Error(`no route ${path}`);
    const req = { query, header: (name: string) => lower[name.toLowerCase()], headers: lower };
    for (const handler of handlers) {
      let advanced = false;
      await handler(req, res, () => {
        advanced = true;
      });
      if (!advanced) break;
    }
    return reply;
  };
}
