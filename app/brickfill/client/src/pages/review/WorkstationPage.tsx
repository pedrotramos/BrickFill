import { ProductPage } from '../ProductPage';

/**
 * Stub created by FE-1; FE-4 owns this file (ui-spec §4.5.2). Until the workstation lands, `/review/:ean` shows the
 * 0.4 product review so `/catalog/:ean` links keep working with no behavior change.
 */
export function WorkstationPage() {
  return <ProductPage />;
}
