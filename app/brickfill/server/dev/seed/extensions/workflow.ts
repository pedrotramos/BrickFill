import type { Layer } from '../layers';
import { insertRows } from '../sql';
import type { CoreDataset } from '../dataset';

export function workflowRows(core: CoreDataset) {
  const approved = core.reviews.filter((row) => row.status === 'APPROVED');
  const published = new Set([...core.showcase.states.PUBLISHED, core.showcase.reopened.ean]);
  return {
    // ever_approved_at is what tells REOPENED from IN_REVIEW (design 4.1): set whenever a decision became APPROVED
    everApproved: approved.map((row) => ({ product_ean: row.product_ean, ever_approved_at: row.updated_at })),
    // the publish job's marker: the version the retailer sees. The REOPENED product keeps the run it was approved on.
    publications: approved
      .filter((row) => published.has(row.product_ean))
      .map((row) => ({
        ean: row.product_ean,
        run_id: row.run_id,
        decision_updated_at: row.updated_at,
        published_at: row.updated_at,
        publish_job_run_id: 7001,
      })),
  };
}

/** Completes PUBLISHED and REOPENED: needs `product_review.ever_approved_at` (BE-3) and `enrichment.publication` (BE-3b). */
export const workflowLayer = (core: CoreDataset): Layer => ({
  id: 'workflow',
  description: 'ever_approved_at on approved decisions and the publication marker of published products',
  requires: [
    { schema: 'app', table: 'product_review', column: 'ever_approved_at' },
    { schema: 'results', table: 'publication' },
  ],
  async apply(db, { schemas }) {
    const rows = workflowRows(core);
    for (const row of rows.everApproved) {
      await db.query(`UPDATE ${schemas.app.sql}.product_review SET ever_approved_at = $2 WHERE product_ean = $1`, [
        row.product_ean,
        row.ever_approved_at,
      ]);
    }
    await insertRows(db, `${schemas.results.sql}.publication`, rows.publications);
  },
});
