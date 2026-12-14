import { Readable } from 'node:stream';
import type { RequestHandler } from 'express';

/**
 * TEST ONLY: runs the handler chain of one recorded route the way Express would, with a request that can also be read
 * as a byte stream (the screenshot upload reads the raw body). Same contract as authz/test-harness `runChain`.
 */
export interface RouteCall {
  headers?: Record<string, string>;
  body?: unknown;
  /** Raw request body, for the routes that read the stream. */
  bytes?: Buffer;
  params?: Record<string, string>;
  query?: Record<string, unknown>;
}

export interface RouteReply {
  status: number;
  body?: Record<string, unknown>;
  /** The body of a reply sent with `send` (the 204 ones). */
  sent: boolean;
}

export async function runRoute(handlers: RequestHandler[], call: RouteCall = {}): Promise<RouteReply> {
  const lower = Object.fromEntries(Object.entries(call.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const reply: RouteReply = { status: 200, sent: false };
  let answered = false;
  const res = {
    locals: {} as Record<string, unknown>,
    headersSent: false,
    status(code: number) {
      reply.status = code;
      return res;
    },
    json(body: RouteReply['body']) {
      reply.body = body;
      answered = true;
      return res;
    },
    send() {
      reply.sent = true;
      answered = true;
      return res;
    },
    setHeader() {
      return res;
    },
    end() {
      answered = true;
    },
  };
  const req = Object.assign(Readable.from(call.bytes ? [call.bytes] : []), {
    method: 'GET',
    headers: lower,
    header: (name: string) => lower[name.toLowerCase()],
    body: call.body,
    params: call.params ?? {},
    query: call.query ?? {},
  });
  for (const handler of handlers) {
    let advanced = false;
    await new Promise<void>((resolve, reject) => {
      const next = (error?: unknown) => {
        advanced = true;
        if (error) reject(error instanceof Error ? error : new Error(String(error)));
        else resolve();
      };
      Promise.resolve(handler(req as never, res as never, next)).then(() => {
        if (!advanced) resolve();
      }, reject);
    });
    if (answered || !advanced) return reply;
  }
  return reply;
}
