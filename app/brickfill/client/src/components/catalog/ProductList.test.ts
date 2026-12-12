import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { parseCatalogProduct, type CatalogProduct } from '../../lib/catalog-query';
import { parseCatalogSearch, toProductsQuery } from '../../lib/catalog-url';
import { ProductList } from './ProductList';

const product = (images: Partial<CatalogProduct['images']> = {}, ean = '7891234567895'): CatalogProduct =>
  parseCatalogProduct({
    ean,
    title: 'JBL Tune 510BT',
    brand: 'JBL',
    category: 'Headphones',
    workflow: { state: 'AWAITING_REVIEW', flags: {}, blockers: [] },
    requiredCovered: 7,
    requiredTotal: 9,
    images: { count: 0, issueCount: 0, primaryThumbUrl: null, ...images },
  })!;

const render = (rows: CatalogProduct[]) =>
  renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(ProductList, {
        rows,
        signalsAvailable: false,
        selected: [],
        selectionMax: 50,
        onToggle: () => undefined,
        pageSelected: false,
        onTogglePage: () => undefined,
      })
    )
  );

describe('ProductList images cell (ui-spec §4.3: "0 ⚠", not a dash)', () => {
  it('shows the number zero with a warning icon and says "No images" to assistive tech', async () => {
    await i18n.changeLanguage('en');
    const html = render([product({ count: 0 })]);
    expect(html).toContain('data-testid="catalog-images-warning"');
    expect(html).toMatch(/data-testid="catalog-images"[^>]*>\s*0/);
    expect(html).toContain('No images');
  });

  it('keeps rows with images as they are: a check, or a warning when some need a look', async () => {
    await i18n.changeLanguage('en');
    const ok = render([product({ count: 3, issueCount: 0 })]);
    expect(ok).toMatch(/data-testid="catalog-images"[^>]*>\s*3/);
    expect(ok).not.toContain('catalog-images-warning');
    const issue = render([product({ count: 4, issueCount: 1 })]);
    expect(issue).toContain('catalog-images-warning');
  });
});

describe('view=gallery before FE-5 lands', () => {
  it('is read and sent to the server, and the one layout still renders the rows', () => {
    const view = parseCatalogSearch('tab=review&view=gallery');
    expect(view.view).toBe('gallery');
    expect(new URLSearchParams(toProductsQuery(view, { limit: 50 })).get('view')).toBe('gallery');
    const html = render([product({}, '7891234567895'), product({}, '7890000000001')]);
    expect(html).toContain('catalog-row-7891234567895');
    expect(html).toContain('catalog-row-7890000000001');
  });
});
