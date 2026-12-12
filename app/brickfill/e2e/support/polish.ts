import type { Page } from '@playwright/test';
import { PRODUCTS } from './fixture';

/** Every screen of the app, as a path a reviewer can open (read-only: nothing here writes). */
export const ROUTES = [
  { name: 'overview', path: '/' },
  { name: 'review', path: '/review' },
  { name: 'batch', path: '/review/batch' },
  { name: 'workstation', path: `/review/${PRODUCTS.keyboard.ean}` },
  { name: 'workstation-images', path: `/review/${PRODUCTS.editAndApprove.ean}?step=images` },
  { name: 'catalog', path: '/catalog' },
  { name: 'catalog-gallery', path: '/catalog?view=gallery' },
  { name: 'runs', path: '/runs' },
  { name: 'run-detail', path: '/runs/1' },
  { name: 'rules', path: '/rules' },
  { name: 'rules-category', path: '/rules/S-HEAD?section=title' },
  { name: 'rule-template', path: '/rules/templates/new' },
  { name: 'team', path: '/team' },
  { name: 'audit', path: '/audit' },
  { name: 'not-found', path: '/no-such-page' },
] as const;

export const LANGUAGES = ['en', 'pt-BR'] as const;
export const SCHEMES = ['light', 'dark'] as const;

/** Chooses the UI language before any page script runs (what the header switcher stores). */
export async function useLanguage(page: Page, language: string): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem('brickfill.language', value), language);
}

/**
 * Waits until a screen is as it will stay: the network quiet, the language applied and no finite animation running (a
 * dialog or a popover fades in, and axe or a layout check would read a frame instead of the end state).
 */
export async function settle(page: Page, language?: string): Promise<void> {
  await page.waitForLoadState('networkidle');
  if (language) await page.waitForFunction((value) => document.documentElement.lang === value, language);
  await page.getByRole('main').first().waitFor();
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((animation) => animation.effect?.getTiming().iterations === Infinity || animation.playState !== 'running')
  );
}

/** Makes the page paint in a color scheme and waits until it has (the app follows the system setting). */
export async function useScheme(page: Page, scheme: (typeof SCHEMES)[number]): Promise<void> {
  await page.emulateMedia({ colorScheme: scheme });
  const dark = 'rgb(17, 23, 28)';
  await page.waitForFunction(
    ([wanted, expected]) => (getComputedStyle(document.body).backgroundColor === expected) === (wanted === 'dark'),
    [scheme, dark] as const
  );
}
