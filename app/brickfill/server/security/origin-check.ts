import type { Request, RequestHandler, Response } from 'express';

/** Custom header the browser only sends from our own code: a cross-site form cannot set it. */
export const UPLOAD_HEADER = 'x-brickfill-upload';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const UPLOAD_ROUTE = /^\/api\/products\/[^/]+\/attributes\/[^/]+\/evidence-files\/?$/;

export function isUploadRoute(method: string, path: string): boolean {
  return method === 'POST' && UPLOAD_ROUTE.test(path);
}

function refuse(res: Response, code: string, error: string) {
  res.status(403).json({ code, error });
}

function hostOf(origin: string): string | null {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.host : null;
  } catch {
    return null;
  }
}

function first(value: string | undefined): string | undefined {
  return value?.split(',')[0]?.trim() || undefined;
}

/**
 * CSRF defence for every request that changes something. A browser always sends Sec-Fetch-Site (cross-site is
 * refused) and, on writes, Origin (must be this app). Clients that send neither (scripts, curl) are not a CSRF
 * vector and pass. The upload route also needs the X-BrickFill-Upload header, which a plain HTML form cannot send.
 *
 * SECURITY_ALLOWED_ORIGINS (comma-separated origins) names extra legitimate origins, for a proxy that rewrites Host.
 */
export function originCheck(env: NodeJS.ProcessEnv = process.env): RequestHandler {
  const extra = new Set(
    (env.SECURITY_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((item) => hostOf(item.trim()))
      .filter((item): item is string => Boolean(item))
  );
  const development = env.NODE_ENV === 'development';

  const originAllowed = (req: Request, origin: string): boolean => {
    const url = (() => {
      try {
        return new URL(origin);
      } catch {
        return null;
      }
    })();
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return false;
    if (development && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return true;
    if (extra.has(url.host)) return true;
    const hosts = [first(req.header('x-forwarded-host')), first(req.header('host'))].filter(Boolean);
    // a page served over https is only matched by an https Origin: a plain-http look-alike is another origin
    const secure = url.protocol === 'https:' || development;
    return secure && hosts.includes(url.host);
  };

  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    if (req.header('sec-fetch-site')?.toLowerCase() === 'cross-site') {
      return refuse(res, 'CROSS_ORIGIN_FORBIDDEN', 'Cross-site requests are not allowed.');
    }
    const origin = req.header('origin');
    if (origin !== undefined && !originAllowed(req, origin)) {
      return refuse(res, 'CROSS_ORIGIN_FORBIDDEN', 'Cross-site requests are not allowed.');
    }
    if (isUploadRoute(req.method, req.path) && !req.header(UPLOAD_HEADER)?.trim()) {
      return refuse(res, 'UPLOAD_HEADER_REQUIRED', 'The upload must come from the BrickFill app.');
    }
    next();
  };
}
