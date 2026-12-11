import type { Application, RequestHandler } from 'express';
import { securityHeaders } from './headers';
import { originCheck } from './origin-check';
import { rateLimit } from './rate-limit';

interface AppKitWithServer {
  server: { extend(fn: (app: Application) => void): void };
}

type Layer = { handle: RequestHandler };
type Router = { stack: Layer[] };

/**
 * Registers headers, origin check and rate limit so that they run before every other handler already on the app:
 * AppKit mounts its plugin routes (/api/files) and the static assets before the extensions, and `app.use` alone
 * would put the middleware after them. The layers are moved right behind Express's own (query, expressInit); if the
 * router has an unexpected shape they simply stay where `use` put them.
 */
export function installSecurity(app: Application, env: NodeJS.ProcessEnv = process.env): void {
  const router = (app as unknown as { _router?: Router })._router;
  const before = router?.stack.length ?? 0;
  app.use(securityHeaders(env), rateLimit(), originCheck(env));
  if (!router || router.stack.length !== before + 3) return;
  const added = router.stack.splice(before, 3);
  const base = router.stack.findIndex((layer) => layer.handle.name === 'expressInit') + 1;
  router.stack.splice(base > 0 ? base : before, 0, ...added);
}

/** The single registry step of this module. */
export function setupSecurity(appkit: AppKitWithServer): void {
  appkit.server.extend((app) => installSecurity(app));
}
