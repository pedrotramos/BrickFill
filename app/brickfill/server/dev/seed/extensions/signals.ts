import type { CoreDataset } from '../dataset';
import type { Layer } from '../layers';
import { insertRows } from '../sql';

/** Signals on every third product: the rest have none, as in a retailer whose data is incomplete. */
export function signalRows(core: CoreDataset) {
  return core.products
    .filter((_, index) => index % 3 === 0)
    .map((product, index) => ({
      product_id: product.product_id,
      ean: product.gtin,
      impact_pct: (index * 7) % 101,
      metric: 'margin',
      signal_date: '2026-11-30',
    }));
}

/** Impact signals (contract v2, BE-12). The `no-signals` profile is a retailer without `v_product_signals`. */
export const signalsLayer = (core: CoreDataset): Layer => ({
  id: 'signals',
  description: 'impact signals on a subset of products',
  requires: [{ schema: 'results', table: 'product_signal' }],
  profiles: ['full'],
  async apply(db, { schemas }) {
    await insertRows(db, `${schemas.results.sql}.product_signal`, signalRows(core));
  },
});
