import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { parseCatalogProduct, type CatalogProduct } from '../../lib/catalog-query';
import { CatalogGallery, CatalogViewToggle } from './CatalogGallery';

const product = (
  over: { ean?: string; state?: string; images?: Partial<CatalogProduct['images']> } = {}
): CatalogProduct =>
  parseCatalogProduct({
    ean: over.ean ?? '7891234567895',
    title: 'JBL Tune 510BT',
    brand: 'JBL',
    category: 'Headphones',
    workflow: { state: over.state ?? 'AWAITING_REVIEW', flags: {}, blockers: [] },
    images: {
      count: 3,
      issueCount: 0,
      primaryThumbUrl: '/api/products/7891234567895/images/abc/file/thumb',
      ...over.images,
    },
  })!;

const render = (rows: CatalogProduct[], selected: string[] = [], max = 50) =>
  renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(CatalogGallery, {
        rows,
        selected,
        selectionMax: max,
        onToggle: () => undefined,
        pageSelected: false,
        onTogglePage: () => undefined,
      })
    )
  );

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('the catalog gallery (ui-spec §4.3)', () => {
  it('shows one tile per product, with the primary photo lazily loaded at a fixed size', () => {
    const html = render([product(), product({ ean: '7890000000001' })]);
    expect(html).toContain('catalog-tile-7891234567895');
    expect(html).toContain('catalog-tile-7890000000001');
    expect(html).toContain('loading="lazy"');
    expect(html).toMatch(/width="320"/);
    expect(html).toMatch(/height="320"/);
  });

  it('names the primary photo with its localized view and place, not only the adjacent product title', async () => {
    const row = parseCatalogProduct({
      ean: '7891234567895',
      title: 'JBL Tune 510BT',
      brand: 'JBL',
      images: {
        count: 3,
        issueCount: 0,
        primaryThumbUrl: '/api/products/7891234567895/images/abc/file/thumb',
        primaryRole: 'FRONT',
        primaryPosition: 1,
      },
    })!;
    for (const [language, expected] of [
      ['en', 'alt="JBL Tune 510BT, front view, cover"'],
      ['pt-BR', 'alt="JBL Tune 510BT, vista frontal, capa"'],
      ['es', 'alt="JBL Tune 510BT, vista frontal, portada"'],
    ] as const) {
      await i18n.changeLanguage(language);
      expect(render([row]), language).toContain(expected);
    }
    await i18n.changeLanguage('en');
  });

  it('opens the review of the product on the Images step', () => {
    expect(render([product()])).toContain('href="/review/7891234567895?step=images"');
  });

  it('shows a corner badge where the images need a look, and none where they are fine', () => {
    expect(render([product({ images: { count: 4, issueCount: 1 } })])).toContain('gallery-issue-badge');
    expect(render([product({ images: { count: 0, issueCount: 0, primaryThumbUrl: null } })])).toContain(
      'gallery-issue-badge'
    );
    expect(render([product()])).not.toContain('gallery-issue-badge');
  });

  it('shows a neutral tile, not a broken image, when a product has no photo', () => {
    const html = render([product({ images: { count: 0, primaryThumbUrl: null } })]);
    expect(html).toContain('gallery-photo-placeholder');
    expect(html).not.toContain('<img');
  });

  it('keeps the selection model of the list: picked tiles say so, busy ones cannot be picked', () => {
    const html = render([product(), product({ ean: '7890000000001', state: 'ENRICHING' })], ['7891234567895']);
    expect(html).toMatch(
      /data-testid="catalog-select-7891234567895"[^>]*role="checkbox"|role="checkbox"[^>]*data-testid="catalog-select-7891234567895"/
    );
    expect(html).toContain('aria-checked="true"');
    const busy = html.match(/<button[^>]*catalog-select-7890000000001[^>]*>/)?.[0] ?? '';
    expect(busy).toContain('disabled');
  });

  it('stops picking at the selection cap, with the reason on the control', () => {
    const html = render([product(), product({ ean: '7890000000001' })], ['7891234567895'], 1);
    const capped = html.match(/<button[^>]*catalog-select-7890000000001[^>]*>/)?.[0] ?? '';
    expect(capped).toContain('disabled');
    expect(capped).toContain('title=');
  });

  it('every control is 44 px on touch by its own classes', () => {
    const html = render([product()]);
    expect(html).toContain('size-11');
    expect(html).toContain('min-h-11');
  });
});

describe('the List | Gallery toggle', () => {
  it('offers both views, in the language of the page, with the current one checked', async () => {
    const html = renderToStaticMarkup(
      createElement(CatalogViewToggle, { value: 'gallery', onChange: () => undefined })
    );
    expect(html).toContain('catalog-view-list');
    expect(html).toContain('catalog-view-gallery');
    expect(html).toMatch(
      /aria-checked="true"[^>]*data-testid="catalog-view-gallery"|data-testid="catalog-view-gallery"[^>]*aria-checked="true"/
    );
    await i18n.changeLanguage('pt-BR');
    expect(
      renderToStaticMarkup(createElement(CatalogViewToggle, { value: 'list', onChange: () => undefined }))
    ).toContain('Galeria');
    await i18n.changeLanguage('en');
  });
});
