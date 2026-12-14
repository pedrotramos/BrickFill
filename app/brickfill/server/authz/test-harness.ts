import type { RequestHandler } from 'express';

/** TEST ONLY: a recording Express stand-in, and a way to run a recorded handler chain the way Express would. */

export type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
export const METHODS: Method[] = ['get', 'post', 'put', 'patch', 'delete'];

export interface RecordedRoute {
  method: Method;
  path: string;
  handlers: (RequestHandler & { capability?: string })[];
}

export function recordingApp() {
  const routes: RecordedRoute[] = [];
  const uses: unknown[] = [];
  const app: Record<string, unknown> = {
    use: (...args: unknown[]) => void uses.push(args),
    all: () => undefined,
  };
  for (const method of METHODS) {
    app[method] = (path: string, ...handlers: RecordedRoute['handlers']) =>
      void routes.push({ method, path, handlers });
  }
  return { app, routes, uses };
}

/** An AppKit-shaped object whose `server.extend` runs against a recording app; `lakebase` is whatever the test gives. */
export function recordingAppkit(lakebase: unknown) {
  const recorded = recordingApp();
  const appkit = {
    lakebase,
    server: { extend: (fn: (app: never) => void) => fn(recorded.app as never) },
  };
  return { appkit, routes: recorded.routes, uses: recorded.uses };
}

export interface Call {
  headers?: Record<string, string>;
  body?: unknown;
  params?: Record<string, string>;
  query?: Record<string, unknown>;
}

export interface Reply {
  status: number;
  body?: Record<string, unknown>;
  /** True when the chain reached the end without anything having answered (the last handler called next). */
  passed: boolean;
  /** True when a handler other than the last one answered (a guard refused). */
  refusedBy?: number;
  locals: Record<string, unknown>;
}

/** Runs the handlers of one route in order, like Express: a handler that calls `next()` hands over to the next. */
export async function runChain(
  handlers: RecordedRoute['handlers'],
  call: Call = {},
  options: { upTo?: number } = {}
): Promise<Reply> {
  const lower = Object.fromEntries(Object.entries(call.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const reply: Reply = { status: 200, passed: false, locals: {} };
  let answered = false;
  const res = {
    locals: reply.locals,
    headersSent: false,
    status(code: number) {
      reply.status = code;
      return res;
    },
    json(body: Reply['body']) {
      reply.body = body;
      answered = true;
      res.headersSent = true;
      return res;
    },
    setHeader() {
      return res;
    },
    end() {
      answered = true;
    },
  };
  const req = {
    method: 'GET',
    headers: lower,
    header: (name: string) => lower[name.toLowerCase()],
    body: call.body,
    params: call.params ?? {},
    query: call.query ?? {},
  };
  const last = options.upTo ?? handlers.length;
  for (let index = 0; index < last; index += 1) {
    let advanced = false;
    await new Promise<void>((resolve, reject) => {
      const next = (error?: unknown) => {
        advanced = true;
        if (error) reject(error instanceof Error ? error : new Error(String(error)));
        else resolve();
      };
      Promise.resolve(handlers[index]!(req as never, res as never, next)).then(() => {
        if (!advanced) resolve();
      }, reject);
    });
    if (answered) {
      if (index < handlers.length - 1) reply.refusedBy = index;
      return reply;
    }
    if (!advanced) return reply;
  }
  reply.passed = true;
  return reply;
}
