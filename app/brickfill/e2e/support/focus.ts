import type { Page } from '@playwright/test';

/** One stop of a keyboard walk. */
export interface Stop {
  /** `data-testid`, else the accessible name, else the tag: enough to tell stops apart in a failure message. */
  id: string;
  tag: string;
  /** The region it sits in: nearest landmark or data-testid ancestor of the list below. */
  region: string;
  /** Position in the document (order of appearance), to prove the order follows the DOM. */
  index: number;
  /** The control is, at its center, covered by something that is not part of it (a sticky bar, a banner). */
  coveredBy: string | null;
  /** The control has no box on screen at all. */
  hidden: boolean;
  /** At least part of it is inside the viewport. */
  inViewport: boolean;
  /** Focus is outside `scope` (a dialog must keep it in). */
  outsideScope: boolean;
  /** Height of the sticky bars at the bottom, so a failure shows what was in the way. */
  bottomBar: number;
}

const REGIONS = [
  'shell-bottom-tabs',
  'decision-bar',
  'queue-bar',
  'identity-strip',
  'attribute-list',
  'evidence-pane',
  'images-step',
  'images-gallery',
  'catalog-gallery',
  'catalog-results',
  'rules-save-bar',
];

/** Describes the focused element. Runs in the page. */
function describeFocus(args: { regions: string[]; scope: string | null; selector: string | null }): Stop | null {
  const el = (args.selector ? document.querySelector(args.selector) : document.activeElement) as HTMLElement | null;
  if (!el || el === document.body || el === document.documentElement) return null;
  const nameOf = (node: Element) =>
    node.getAttribute('data-testid') ||
    node.getAttribute('aria-label') ||
    (node.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40) ||
    node.tagName.toLowerCase();
  const path = (node: Element) => {
    const parts: string[] = [];
    for (let n: Element | null = node; n && parts.length < 4; n = n.parentElement) {
      parts.push(
        `${n.tagName.toLowerCase()}${n.getAttribute('data-testid') ? `[${n.getAttribute('data-testid')}]` : ''}`
      );
    }
    return parts.join('<');
  };
  const box = el.getBoundingClientRect();
  const hidden = box.width === 0 || box.height === 0;
  const viewportHeight = window.innerHeight;
  const visibleTop = Math.max(box.top, 0);
  const visibleBottom = Math.min(box.bottom, viewportHeight);
  const inViewport = visibleBottom > visibleTop && box.right > 0 && box.left < window.innerWidth;
  // the point to test: the middle of the part that is on screen
  const x = Math.min(Math.max((box.left + box.right) / 2, 1), window.innerWidth - 1);
  const y = (visibleTop + visibleBottom) / 2;
  const top = hidden || !inViewport ? null : document.elementFromPoint(x, y);
  const mine = top && (el.contains(top) || top.contains(el) || top.closest('label')?.control === el);
  let region = 'page';
  for (const id of args.regions) {
    if (el.closest(`[data-testid="${id}"]`)) {
      region = id;
      break;
    }
  }
  if (region === 'page') region = (el.closest('nav')?.tagName.toLowerCase() ?? el.closest('main')) ? 'main' : 'page';
  const all = Array.from(document.querySelectorAll('*'));
  const bars = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-testid="shell-bottom-tabs"], [data-testid="decision-bar"], [data-testid="rules-save-bar"]'
    )
  );
  return {
    id: nameOf(el),
    tag: el.tagName.toLowerCase(),
    region,
    index: all.indexOf(el),
    coveredBy: top && !mine ? path(top) : null,
    hidden,
    inViewport,
    outsideScope: args.scope ? !el.closest(args.scope) : false,
    bottomBar: Math.max(0, ...bars.map((bar) => Math.max(0, viewportHeight - bar.getBoundingClientRect().top))),
  };
}

export async function focused(
  page: Page,
  scope: string | null = null,
  selector: string | null = null
): Promise<Stop | null> {
  return page.evaluate(describeFocus, { regions: REGIONS, scope, selector });
}

/** Presses Tab `max` times (or until focus comes back to where it started) and returns every stop. */
export async function tabThrough(page: Page, max: number, scope: string | null = null): Promise<Stop[]> {
  const stops: Stop[] = [];
  for (let step = 0; step < max; step += 1) {
    await page.keyboard.press('Tab');
    // the browser scrolls the control into view; read it once that has painted
    await page.evaluate(
      () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    );
    const stop = await focused(page, scope);
    if (!stop) break; // focus left the page (the browser's own UI)
    if (stops.length && stops[0]!.id === stop.id && stops[0]!.index === stop.index) break; // one full cycle
    stops.push(stop);
  }
  return stops;
}

/** A readable list of what went wrong in a walk (empty when it is fine). */
export function problems(stops: Stop[]): string[] {
  return stops.flatMap((stop, position) => {
    const found: string[] = [];
    if (stop.hidden) found.push('has no box');
    else if (!stop.inViewport) found.push('is not on screen');
    if (stop.coveredBy) found.push(`is covered by ${stop.coveredBy} (bars ${stop.bottomBar}px)`);
    if (stop.outsideScope) found.push('is outside the dialog');
    return found.map((what) => `#${position + 1} ${stop.id} (${stop.region}) ${what}`);
  });
}
