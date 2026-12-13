import type { Page } from '@playwright/test';
import { ROUTES as ALL_ROUTES } from './routes';

/**
 * The screens of the layout pass: the central route registry (support/routes.ts), without the old 0.4.x addresses, which
 * only redirect to a screen that is already in it. A new route is added there once.
 */
export const ROUTES = ALL_ROUTES.filter((route) => !route.name.startsWith('legacy')).map((route) => ({
  name: route.name.replace(/\W+/g, '-'),
  path: route.path,
}));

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
