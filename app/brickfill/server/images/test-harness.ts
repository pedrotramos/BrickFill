import { Readable } from 'node:stream';
import type { RequestHandler } from 'express';

/**
 * TEST ONLY: runs the handler chain of one recorded route like Express would, and keeps what the image routes need
 * to be checked: the status, the headers, the JSON body or the bytes that were sent, and a request that is a byte
 * stream (the upload reads its raw body).
 */
export interface ImageCall {
  headers?: Record<string, string>;
  body?: unknown;
  bytes?: Buffer;
  params?: Record<string, string>;
  query?: Record<string, unknown>;
}

export interface ImageReply {
  status: number;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
  bytes?: Buffer;
}

export async function callImageRoute(handlers: RequestHandler[], call: ImageCall = {}): Promise<ImageReply> {
  const lower = Object.fromEntries(Object.entries(call.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const reply: ImageReply = { status: 200, headers: {} };
  let answered = false;
  const set = (name: string | Record<string, string>, value?: string) => {
    if (typeof name === 'string') reply.headers[name] = String(value);
    else for (const [k, v] of Object.entries(name)) reply.headers[k] = String(v);
    return res;
  };
  const res = {
    locals: {} as Record<string, unknown>,
    headersSent: false,
    status(code: number) {
      reply.status = code;
      return res;
    },
    json(body: ImageReply['body']) {
      reply.body = body;
      answered = true;
      return res;
    },
    send(body?: unknown) {
      if (Buffer.isBuffer(body)) reply.bytes = body;
      answered = true;
      return res;
    },
    end(body?: unknown) {
      if (Buffer.isBuffer(body)) reply.bytes = body;
      answered = true;
      return res;
    },
    set,
    setHeader: set,
    type(value: string) {
      reply.headers['Content-Type'] = value;
      return res;
    },
  };
  const req = Object.assign(Readable.from(call.bytes ? [call.bytes] : []), {
    method: 'GET',
    headers: lower,
    header: (name: string) => lower[name.toLowerCase()],
    get: (name: string) => lower[name.toLowerCase()],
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
