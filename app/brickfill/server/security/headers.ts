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
 * Hash of the one inline script AppKit puts in every page (`window.__appkit__ = JSON.parse(...)`, server/utils.js of
 * @databricks/appkit, the same text in development and production). Allowing it by hash keeps `script-src` free of
 * `unsafe-inline`. A test recomputes it from the installed AppKit, so an upgrade that changes the script fails there.
 */
export const APPKIT_CONFIG_SCRIPT_HASH = "'sha256-yVrk4LyjmPl8qTBbtBYK/+wmplRptpNXKEcL/TXUIlM='";

/** What the development server needs on top of the production policy (see server/dev/csp.ts). */
export interface CspExtension {
  scriptSrc?: readonly string[];
  connectSrc?: readonly string[];
}

const extensions: CspExtension[] = [];

/**
 * Registers extra sources. Only the development entry (server/dev, never part of the production build) calls this, and
 * buildCsp ignores every extension unless NODE_ENV is exactly `development`, so a production process never uses one.
 */
export function registerCspExtension(extension: CspExtension): void {
  extensions.push(extension);
}

export function clearCspExtensions(): void {
  extensions.length = 0;
}

/**
 * The Content-Security-Policy of the app: everything from its own origin. Styles allow inline because the UI
 * libraries set style attributes; scripts do not (the built page has no inline script) apart from AppKit's config
 * script, allowed by hash. In development the registered extensions add the Vite preamble and the HMR websocket.
 */
export function buildCsp(
  env: NodeJS.ProcessEnv = process.env,
  registered: readonly CspExtension[] = extensions
): string {
  const logo = logoOrigin(env);
  const dev = env.NODE_ENV === 'development' ? registered : [];
  const scripts = ["'self'", APPKIT_CONFIG_SCRIPT_HASH, ...dev.flatMap((item) => item.scriptSrc ?? [])];
  const connect = dev.flatMap((item) => item.connectSrc ?? []);
  return [
    "default-src 'self'",
    `script-src ${scripts.join(' ')}`,
    ...(connect.length ? [`connect-src 'self' ${connect.join(' ')}`] : []),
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
