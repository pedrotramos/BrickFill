import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { USERS } from '../support/fixture';
import { ROUTES, settle, useLanguage } from '../support/polish';

/**
 * FE-9 layout pass in the en-XA pseudo-locale (accented English, every word about 40 percent longer, dev builds only):
 * at 1280 and 390 px no state tag, flag, button or tab has its text cut off or spilling out of its box, nothing sits
 * outside a clipping parent, and the page never scrolls sideways. Only identifiers (GTIN, ids) may be truncated.
 * `E2E_SHOTS_DIR=<dir>` also writes a screenshot of every route and width there (the pull request's pr-assets branch).
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

const WIDTHS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
] as const;

/** What must never be cut: tags, flags, badges, buttons, tabs and menu items. Identifiers are marked data-truncate. */
const CANDIDATES = [
  '[data-testid="workflow-badge"]',
  '[data-slot="badge"]',
  'button',
  '[role="button"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="option"]',
  'a[data-slot="button"]',
  '[data-testid^="rules-tab-"]',
  '[data-testid^="catalog-tab-"]',
  'nav a',
  'th',
].join(',');

interface Cut {
  where: string;
  text: string;
  why: string;
}

/** Runs in the page: every visible candidate whose text is cut, spills out of its box or sits under a clipping parent. */
function findCuts(selector: string): Cut[] {
  const cuts: Cut[] = [];
  const describe = (el: Element) => {
    const id = el.getAttribute('data-testid');
    return id
      ? `[data-testid=${id}]`
      : `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).split(' ')[0]}` : ''}`;
  };
  const clippers = (el: Element) => {
    const list: Element[] = [];
    for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      // overflow auto and scroll are scrolling containers (a tab strip, a table), the text can still be reached
      if (/(hidden|clip)/.test(style.overflowX) || /(hidden|clip)/.test(style.overflowY)) list.push(parent);
    }
    return list;
  };
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    if (box.width === 0 || box.height === 0 || style.visibility === 'hidden' || style.display === 'none') continue;
    if (el.closest('[data-truncate], [aria-hidden="true"], .sr-only')) continue;
    const text = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    if (!text) continue;
    const where = describe(el);
    // 1. the element's own text is cut: ellipsis, or content wider or taller than the box
    if (style.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1) {
      cuts.push({ where, text, why: `ellipsis at ${el.clientWidth}px, text needs ${el.scrollWidth}px` });
      continue;
    }
    if (style.display !== 'inline' && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)) {
      if (!/(auto|scroll)/.test(style.overflowX + style.overflowY)) {
        cuts.push({
          where,
          text,
          why: `content ${el.scrollWidth}x${el.scrollHeight} in box ${el.clientWidth}x${el.clientHeight}`,
        });
        continue;
      }
    }
    // 2. a descendant truncates (a label with .truncate inside the button)
    const inner = Array.from(el.querySelectorAll<HTMLElement>('*')).find((child) => {
      if (child.closest('[data-truncate]')) return false;
      const childStyle = getComputedStyle(child);
      return childStyle.textOverflow === 'ellipsis' && child.scrollWidth > child.clientWidth + 1;
    });
    if (inner) {
      cuts.push({
        where,
        text,
        why: `inner ${describe(inner)} is ellipsized (${inner.clientWidth}px of ${inner.scrollWidth}px)`,
      });
      continue;
    }
    // 3. the box is partly hidden by a parent that clips
    for (const clipper of clippers(el)) {
      const parent = clipper.getBoundingClientRect();
      // a visually hidden header (the stacked tables of a phone) clips on purpose
      if (parent.width <= 2 || parent.height <= 2) break;
      if (
        box.left < parent.left - 1 ||
        box.right > parent.right + 1 ||
        box.top < parent.top - 1 ||
        box.bottom > parent.bottom + 1
      ) {
        cuts.push({ where, text, why: `clipped by ${describe(clipper)}` });
        break;
      }
    }
  }
  return cuts;
}

async function openIn(page: Page, language: string, path: string) {
  await useLanguage(page, language);
  await page.goto(path);
  await settle(page, language);
  // the language really is on: the shell speaks accented letters (a product title is catalog data, never translated)
  await expect(page.locator('body')).toContainText(/[À-ɏ]/);
}

/** en-XA at both widths; Portuguese, the longest shipped language, on the phone where room is tightest. */
const PASSES = [
  { language: 'en-XA', sizes: WIDTHS },
  { language: 'pt-BR', sizes: WIDTHS.filter((size) => size.name === 'phone') },
] as const;

for (const { language, sizes } of PASSES) {
  for (const size of sizes) {
    test.describe(`${language} at ${size.width} px`, () => {
      test.use({ viewport: { width: size.width, height: size.height } });

      for (const route of ROUTES) {
        test(`${route.name}: no state tag, button or tab is cut off`, async ({ page }, testInfo) => {
          await openIn(page, language, route.path);
          const cuts = await page.evaluate(findCuts, CANDIDATES);
          const sideways = await page.evaluate(() => {
            const width = document.documentElement.clientWidth;
            if (document.documentElement.scrollWidth <= width + 1) return [];
            // what reaches past the right edge (outside a scrolling container), for the failure message
            return Array.from(document.querySelectorAll<HTMLElement>('body *'))
              .filter(
                (el) =>
                  el.getBoundingClientRect().right > width + 1 &&
                  !el.closest('[class*="overflow-x-auto"], [class*="overflow-auto"]')
              )
              .slice(0, 5)
              .map(
                (el) =>
                  `${el.tagName.toLowerCase()}[${el.getAttribute('data-testid') ?? String(el.className).slice(0, 50)}] right=${Math.round(el.getBoundingClientRect().right)} of ${width}`
              );
          });
          const shot = await page.screenshot({ fullPage: true });
          await testInfo.attach(`${route.name}-${language}-${size.name}.png`, { body: shot, contentType: 'image/png' });
          if (process.env.E2E_SHOTS_DIR) {
            mkdirSync(process.env.E2E_SHOTS_DIR, { recursive: true });
            writeFileSync(join(process.env.E2E_SHOTS_DIR, `${language}-${size.name}-${route.name}.png`), shot);
          }
          expect(cuts, JSON.stringify(cuts, null, 1)).toEqual([]);
          expect(sideways, 'the page scrolls sideways').toEqual([]);
        });
      }
    });
  }
}
