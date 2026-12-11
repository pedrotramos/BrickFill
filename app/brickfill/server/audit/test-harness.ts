import type { Queryable } from '../lakebase-lock';
import { setupAuditRoutes } from '../routes/audit-routes';

/** TEST ONLY: mounts the audit routes on a recording app and calls them like Express would. */

type Handler = (req: unknown, res: unknown) => Promise<void> | void;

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
  const routes = new Map<string, Handler>();
  setupAuditRoutes(
    {
      lakebase: db,
      server: {
        extend(fn) {
          fn({ get: (path: string, handler: Handler) => void routes.set(path, handler) } as never);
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
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const res = {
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
    const handler = routes.get(path);
    if (!handler) throw new Error(`no route ${path}`);
    await handler({ query, header: (name: string) => lower[name.toLowerCase()] }, res);
    return reply;
  };
}
