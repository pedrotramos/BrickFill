import type { RequestHandler } from 'express';

export type CspMode = 'enforce' | 'report-only';

/** CSP_MODE=enforce (default) | report-only. Anything else enforces: a typo must not switch the policy off. */
export function cspMode(env: NodeJS.ProcessEnv = process.env): CspMode {
  return env.CSP_MODE?.trim().toLowerCase() === 'report-only' ? 'report-only' : 'enforce';
}

/** The origin of an https customer logo, so img-src can name it; null for a relative path or anything else. */
function logoOrigin(env: NodeJS.ProcessEnv): string | null {
  const value = env.BRAND_CUSTOMER_LOGO_URL?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    // `origin` is scheme://host[:port] only: nothing from the path or query can reach the policy
    return url.protocol === 'https:' && /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(url.origin) ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The Content-Security-Policy of the app: everything from its own origin. Styles allow inline because the UI
 * libraries set style attributes; scripts do not (the built page has no inline script).
 */
export function buildCsp(env: NodeJS.ProcessEnv = process.env): string {
  const logo = logoOrigin(env);
  return [
    "default-src 'self'",
    `img-src 'self' data: blob:${logo ? ` ${logo}` : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'self'",
  ].join('; ');
}

const PERMISSIONS_POLICY = [
  'accelerometer',
  'camera',
  'geolocation',
  'gyroscope',
  'magnetometer',
  'microphone',
  'payment',
  'usb',
]
  .map((feature) => `${feature}=()`)
  .join(', ');

/** Sets the security headers before anything else answers; a route that needs a different value overwrites it. */
export function securityHeaders(env: NodeJS.ProcessEnv = process.env): RequestHandler {
  const csp = buildCsp(env);
  const cspHeader = cspMode(env) === 'report-only' ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy';
  return (_req, res, next) => {
    res.setHeader(cspHeader, csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  };
}
