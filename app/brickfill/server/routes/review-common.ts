import type { Application, Request } from 'express';
import { z } from 'zod';
import { readAppSchema } from '../app-config';
import type { LockingPool, Queryable } from '../lakebase-lock';
import { readResultsSchema } from '../lakebase-queries';
import { MANUAL_EVIDENCE_VOLUME, type ManualEvidenceInput, parseManualScreenshotPath } from '../manual-evidence';

export interface VolumeHandle {
  upload(path: string, contents: Buffer, options?: { overwrite?: boolean }): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export interface ManualEvidenceStore {
  /** Absolute root of the manual evidence Volume; undefined disables screenshot uploads. */
  root?: string;
  volume(): VolumeHandle;
}

function isVolumeFactory(value: unknown): value is (volume: string) => unknown {
  return typeof value === 'function';
}

function isVolumeHandle(value: unknown): value is VolumeHandle {
  return Boolean(value) && typeof value === 'object' && value !== null && 'upload' in value && 'exists' in value;
}

/** The files plugin is registered with a dynamic name, so its accessor is narrowed at runtime. */
export function manualEvidenceStore(appkit: object, root: string | undefined): ManualEvidenceStore {
  const accessor = 'files' in appkit ? appkit.files : undefined;
  return {
    root,
    volume() {
      if (!isVolumeFactory(accessor)) throw new Error('Files plugin is not registered');
      const handle = accessor(MANUAL_EVIDENCE_VOLUME);
      if (!isVolumeHandle(handle)) throw new Error('Manual evidence Volume is not configured');
      return handle;
    },
  };
}

export interface AppKitWithLakebase {
  lakebase: Queryable & { pool: LockingPool };
  server: {
    extend(fn: (app: Application) => void): void;
  };
}

/** The enrichment run the page showed; null before the product has one. */
export const RunId = z.string().max(100).nullable().optional().default(null);

/** Columns of an evidence row, in the order of the positional parameters used by the INSERTs below. */
export function evidenceParams(
  evidence: ManualEvidenceInput,
  screenshot: { sha256: string; contentType: string } | undefined
) {
  return [
    evidence.sourceUrl ?? null,
    evidence.excerpt ?? null,
    evidence.note ?? null,
    evidence.screenshotPath ?? null,
    screenshot?.sha256 ?? null,
    screenshot?.contentType ?? null,
  ];
}

export async function readBody(req: Request, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += part.length;
    if (total > limit) return undefined;
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}

/**
 * Every write of a product (decision, edits, evidence) runs under the product's lock, so an edit and an approval never
 * interleave: an edit reopens the approval in its own transaction, and an approval sees every edit committed before.
 */
export const productKey = (schema: string, ean: string) => `${schema}.review:${ean}`;

/** An approval covers the content the reviewer saw: changing an edit or an evidence reopens it. */
export async function reopenApproval(client: Queryable, S: string, ean: string, user: { email: string; id: string }) {
  await client.query(
    `WITH reopened AS (
       UPDATE ${S}.product_review SET status = 'IN_REVIEW', updated_by = $2, updated_at = NOW()
       WHERE product_ean = $1 AND status = 'APPROVED'
       RETURNING product_ean
     )
     INSERT INTO ${S}.audit_event
       (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id)
     SELECT product_ean, 'REVIEW_REOPENED', 'review.status', 'APPROVED', 'IN_REVIEW',
            'Content changed after the approval.', $2, $3
     FROM reopened`,
    [ean, user.email, user.id]
  );
}

export const lastEventQuery = (S: string) =>
  `SELECT MAX(id)::text AS last_event_id FROM ${S}.audit_event WHERE product_ean = $1`;
export const lastEventOf = (rows: Record<string, unknown>[]) => {
  const value = rows[0]?.last_event_id;
  return typeof value === 'string' ? value : null;
};

/** Unique violation: another active edit of the same attribute exists (only possible outside withLock). */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}

/** What the review, edit and evidence routes share: the schemas, the database and the manual evidence Volume. */
export interface ReviewContext {
  appkit: AppKitWithLakebase;
  schemaName: string;
  /** The app schema as a quoted SQL identifier. */
  S: string;
  /** The results schema as a quoted SQL identifier. */
  results: string;
  manualEvidence: ManualEvidenceStore;
  /** The screenshot must have been stored by this server for the same product/attribute and still exist. */
  verifiedScreenshot(
    evidence: ManualEvidenceInput,
    ean: string,
    attributeCode: string
  ): Promise<{ ok: true; screenshot: ReturnType<typeof parseManualScreenshotPath> } | { ok: false }>;
  /** Attribute codes are free-form in the contract, so only those of the product's latest result are accepted. */
  productHasAttribute(ean: string, attributeCode: string): Promise<boolean>;
}

export function createReviewContext(appkit: AppKitWithLakebase, manualEvidence: ManualEvidenceStore): ReviewContext {
  const { name: schemaName, sql: S } = readAppSchema();
  const results = readResultsSchema();
  return {
    appkit,
    schemaName,
    S,
    results,
    manualEvidence,
    async verifiedScreenshot(evidence, ean, attributeCode) {
      if (!evidence.screenshotPath) return { ok: true as const, screenshot: undefined };
      const parsed = parseManualScreenshotPath(manualEvidence.root, evidence.screenshotPath, ean, attributeCode);
      if (!parsed) return { ok: false as const };
      const exists = await manualEvidence.volume().exists(evidence.screenshotPath);
      return exists ? { ok: true as const, screenshot: parsed } : { ok: false as const };
    },
    async productHasAttribute(ean, attributeCode) {
      const table = `${results}.product_attribute`;
      const exists = await appkit.lakebase.query('SELECT to_regclass($1) IS NOT NULL AS exists', [table]);
      if (exists.rows[0]?.exists !== true) return false;
      const found = await appkit.lakebase.query(
        `SELECT 1 FROM ${table} a
         JOIN ${results}.product_enrichment e ON e.ean = a.ean AND e.run_id = a.run_id
         WHERE a.ean = $1 AND a.attribute_code = $2 LIMIT 1`,
        [ean, attributeCode]
      );
      return found.rows.length > 0;
    },
  };
}
