import type { Request, RequestHandler } from 'express';
import { sendError } from '../http-errors';

/** Custom header the browser only sends from our own code: a cross-site form cannot set it. */
export const UPLOAD_HEADER = 'x-brickfill-upload';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const UPLOAD_ROUTE = /^\/api\/products\/[^/]+\/attributes\/[^/]+\/evidence-files\/?$/;

export function isUploadRoute(method: string, path: string): boolean {
  return method === 'POST' && UPLOAD_ROUTE.test(path);
}

const WEB_SCHEMES = new Set(['https:', 'http:']);

/**
 * The value when it is exactly a serialized web origin (`scheme://host[:port]`, as a browser sends it), else null:
 * a path, query, fragment, credentials, trailing slash, default port, upper case or `null` all fail, because the
 * parsed `.origin` would differ from the text.
 */
export function exactOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return WEB_SCHEMES.has(url.protocol) && url.origin === value ? url.origin : null;
  } catch {
    return null;
  }
}

const DEFAULT_PORTS: Record<string, string> = { 'https:': '443', 'http:': '80' };

/**
 * The origin of `scheme://host` (host lower-cased, default port dropped), or null when the Host header is anything
 * but a host and optional port (a path, credentials or other junk would otherwise parse to some other host).
 */
function originOf(scheme: string, host: string): string | null {
  try {
    const url = new URL(`${scheme}//${host}`);
    const given = host.toLowerCase();
    return given === url.host || given === `${url.host}:${DEFAULT_PORTS[scheme]}` ? url.origin : null;
  } catch {
    return null;
  }
}

function first(value: string | undefined): string | undefined {
  return value?.split(',')[0]?.trim() || undefined;
}

/**
 * CSRF defence for every request that changes something. A browser always sends Sec-Fetch-Site (cross-site is
 * refused) and, on writes, Origin (must be exactly this app's origin). Clients that send neither (scripts, curl) are
 * not a CSRF vector and pass. The upload route also needs the X-BrickFill-Upload header, which a plain HTML form
 * cannot send.
 *
 * The app's own origin is the request's X-Forwarded-Host (else Host) with the scheme of X-Forwarded-Proto; without
 * that header it is https (also http in development). SECURITY_ALLOWED_ORIGINS (comma-separated bare origins,
 * `https://host[:port]`) names extra legitimate origins, compared exactly; an entry that is not a bare origin is
 * ignored.
 */
export function originCheck(env: NodeJS.ProcessEnv = process.env): RequestHandler {
  const extra = new Set(
    (env.SECURITY_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((item) => exactOrigin(item.trim()))
      .filter((item): item is string => Boolean(item))
  );
  const development = env.NODE_ENV === 'development';

  const ownOrigins = (req: Request): string[] => {
    const hosts = [first(req.header('x-forwarded-host')), first(req.header('host'))].filter((host): host is string =>
      Boolean(host)
    );
    const proto = first(req.header('x-forwarded-proto'))?.toLowerCase();
    const schemes =
      proto === 'https' || proto === 'http' ? [`${proto}:`] : development ? ['https:', 'http:'] : ['https:'];
    return hosts
      .flatMap((host) => schemes.map((scheme) => originOf(scheme, host)))
      .filter((origin): origin is string => Boolean(origin));
  };

  const originAllowed = (req: Request, value: string): boolean => {
    const origin = exactOrigin(value);
    if (!origin) return false;
    if (development && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname)) return true;
    return extra.has(origin) || ownOrigins(req).includes(origin);
  };

  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    if (req.header('sec-fetch-site')?.toLowerCase() === 'cross-site') {
      return sendError(res, 403, 'CROSS_ORIGIN_FORBIDDEN');
    }
    const origin = req.header('origin');
    if (origin !== undefined && !originAllowed(req, origin)) {
      return sendError(res, 403, 'CROSS_ORIGIN_FORBIDDEN');
    }
    if (isUploadRoute(req.method, req.path) && !req.header(UPLOAD_HEADER)?.trim()) {
      return sendError(res, 403, 'UPLOAD_HEADER_REQUIRED');
    }
    next();
  };
}
