import { z } from 'zod';

/*
 * Zod's fast path compiles object parsers with `new Function`, and probes for it with `new Function("")`. Under the
 * app's Content-Security-Policy (no `unsafe-eval`) the probe throws, Zod catches it, and the browser still reports a
 * `securitypolicyviolation`. Jitless mode skips the probe and the compiled path: parsing is a little slower and
 * identical in result, and the page raises no violation.
 *
 * This module must be the FIRST import of main.tsx: the flag is read when a schema is built, and every module that
 * defines a schema (lib/api/client.ts, AppShell/shell-status.ts) is evaluated after it. Covered by
 * e2e/specs/csp.spec.ts and zod-config.test.ts.
 */
z.config({ jitless: true });
