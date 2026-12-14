import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ROUTES } from '../support/routes';

/**
 * The route gates (csp, axe, touch) walk `support/routes.ts`. This keeps that list complete: it is compared with the
 * paths the router itself declares, read from the source, so a route added to the app and not to the list fails here.
 */

const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

/** `path: '/x'` of the router's children, and the `from: '/y'` of every legacy redirect (also routes of the router). */
function declaredPaths(): string[] {
  const app = source('../../client/src/App.tsx');
  const navigation = source('../../client/src/components/AppShell/navigation.ts');
  const router = [...app.matchAll(/\bpath:\s*'([^']+)'/g)].map((match) => match[1]!);
  const legacy = [...navigation.slice(navigation.indexOf('LEGACY_REDIRECTS')).matchAll(/\bfrom:\s*'([^']+)'/g)].map(
    (match) => match[1]!
  );
  return [...router, ...legacy];
}

test('the router declares routes, and the registry lists every one of them', () => {
  const declared = declaredPaths();
  // a regex that stopped matching must not make this pass with nothing to compare
  expect(declared.length).toBeGreaterThan(15);
  expect(declared).toContain('/runs/:requestId');
  expect(declared).toContain('/catalog/:ean');
  const covered = new Set(ROUTES.map((route) => route.declared));
  expect(
    declared.filter((path) => !covered.has(path)),
    'declared in the router, missing from e2e/support/routes.ts'
  ).toEqual([]);
});

test('the registry lists nothing the router no longer declares, and each address matches its pattern', () => {
  const declared = new Set(declaredPaths());
  expect(
    ROUTES.filter((route) => !declared.has(route.declared)).map((route) => route.declared),
    'in e2e/support/routes.ts, not in the router'
  ).toEqual([]);
  for (const route of ROUTES) {
    if (route.declared === '*') continue;
    const pattern = new RegExp(`^${route.declared.replace(/:[^/]+/g, '[^/?#]+')}$`);
    expect(route.path.split(/[?#]/)[0], route.name).toMatch(pattern);
  }
  expect(new Set(ROUTES.map((route) => route.name)).size).toBe(ROUTES.length);
});
