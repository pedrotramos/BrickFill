import { createHash } from 'node:crypto';
import { registerCspExtension, type CspExtension } from '../security/headers';

/**
 * What Vite's development server needs from the Content-Security-Policy, and nothing in production does:
 * - script-src: the React refresh preamble, an inline module script Vite injects into index.html. Allowed by hash,
 *   computed from the plugin's own text so a Vite or plugin upgrade cannot leave it stale (no `unsafe-inline`);
 * - connect-src: the HMR websocket, on loopback and on whatever port Vite found free (24678 by default).
 *
 * Lives in server/dev: it is run by tsx and never built, and server/dev/build-artifact.test.ts keeps it out of dist.
 */
export async function devCspExtension(): Promise<CspExtension> {
  const { default: react } = (await import('@vitejs/plugin-react')) as {
    default: { preambleCode: string };
  };
  const preamble = react.preambleCode.replace('__BASE__', '/');
  const hash = createHash('sha256').update(preamble).digest('base64');
  return { scriptSrc: [`'sha256-${hash}'`], connectSrc: ['ws://localhost:*', 'ws://127.0.0.1:*'] };
}

/** Registers the extension when running in development; a no-op anywhere else (headers.ts also ignores it). */
export async function registerDevCsp(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (env.NODE_ENV !== 'development') return;
  registerCspExtension(await devCspExtension());
}
