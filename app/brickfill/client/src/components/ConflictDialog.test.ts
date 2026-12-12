import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import i18n from '../i18n';
import { ConflictChangesTable } from './ConflictDialog';

const render = (
  changes: { field: string | null; label: string | null; before: string | null; after: string | null }[]
) => renderToStaticMarkup(createElement(ConflictChangesTable, { changes }));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('what changed, in the conflict dialog', () => {
  const longValue = 'a1b2c3d4'.repeat(8) + ',' + 'e5f6a7b8'.repeat(8);

  it('lets a long value wrap in the before and the after cells, and in the field name, and fixes the layout to the dialog', () => {
    const html = render([{ field: 'images.set', label: null, before: longValue, after: longValue }]);
    expect(html).toContain('table-fixed');
    expect(html.match(/\[overflow-wrap:anywhere\]/g)?.length).toBe(3);
    expect(html).toContain(longValue);
  });

  it('shows the empty word for a missing value and the label before the field', () => {
    const html = render([{ field: 'color', label: 'Color', before: null, after: 'Blue' }]);
    expect(html).toContain('Color');
    expect(html).toContain(i18n.t('common:conflict.empty'));
    expect(html).toContain('Blue');
  });
});
