import { z } from 'zod';
import { readAppSchema } from '../app-config';
import { can, requireCapability } from '../authz';
import { registerImageFactsProvider } from '../blockers';
import type { JobRunner } from '../enrichment-job';
import { sendError } from '../http-errors';
import { writeImageEvent, type ImageEvent } from '../images/audit';
import { galleryDto, type GalleryDto } from '../images/dto';
import { sendImageConflict, sendImageError } from '../images/errors';
import { imageFileHeaders, resolveVariant, type ImageFiles } from '../images/files';
import {
  compactPositions,
  mergeSet,
  parseRejection,
  parseRestore,
  parseRightsChange,
  validateSet,
  type EffectiveImage,
  type RightsState,
} from '../images/model';
import {
  effectiveOf,
  loadImageRows,
  loadSetState,
  reconcileUploads,
  readImageFacts,
  type ImageRow,
  type Schemas,
} from '../images/store';
import { reviewer, type Reviewer } from '../identity';
import { withLock, type Queryable } from '../lakebase-lock';
import { readResultsSchema } from '../lakebase-queries';
import { MAX_SCREENSHOT_BYTES, ProductEan, contentTypeOf, detectImage, sha256 } from '../manual-evidence';
import { currentRun, type CurrentRun } from '../review-decision';
import {
  lastEventOf,
  lastEventQuery,
  productKey,
  readBody,
  readConflict,
  reopenApproval,
  type AppKitWithLakebase,
  type ManualEvidenceStore,
} from './review-common';

/** The Jobs side of the uploads: the id of the `images` job (null turns uploads off) and a way to start and read runs. */
export interface ImagesJob {
  readonly jobId: number | null;
  runner: Pick<JobRunner, 'start' | 'run'>;
}

export interface ImageRoutesDeps {
  /** Reads a stored image by its path relative to the Volume (the evidence Volume, or the manual one for `manual/...`). */
  files: ImageFiles;
  /** The manual evidence Volume: where an upload's original is stored before the job processes it. */
  manualEvidence: ManualEvidenceStore;
  job: ImagesJob;
}

const ImageId = z.string().regex(/^[0-9a-f]{32}$/);
const SetBody = z.object({
  items: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        selected: z.boolean(),
        position: z.number().int().min(1).max(1000).nullable(),
      })
    )
    .max(100),
  confirm: z.boolean(),
  expectedEventId: z
    .union([z.string().regex(/^\d{1,19}$/), z.number().int().nonnegative()])
    .nullable()
    .transform((value) => (value === null ? null : String(value))),
});

/** The image API (design 4.10): gallery, atomic set, reject/restore, rights, uploads and the file route. */
export async function setupImageRoutes(appkit: AppKitWithLakebase, deps: ImageRoutesDeps) {
  const { name: schemaName, sql: S } = readAppSchema();
  const results = readResultsSchema();
  const schemas: Schemas = { S, results };
  const db = appkit.lakebase;
  const mayRead = requireCapability('catalog.read');
  const mayAct = requireCapability('review.act');

  // The blockers of an approval read the same facts as the gallery (BE-9 hook).
  registerImageFactsProvider((client, given, ean, run) => readImageFacts(client, given, ean, run));

  const runOf = (runId: number) => deps.job.runner.run(runId);
  /** The gallery as one DTO, read through `client` (a transaction when the write has just changed it). */
  async function gallery(client: Queryable, ean: string, run: CurrentRun | undefined): Promise<GalleryDto> {
    const state = await loadSetState(client, schemas, ean, run);
    return galleryDto(state, lastEventOf((await client.query(lastEventQuery(S), [ean])).rows));
  }

  const audit = (client: Queryable, user: Reviewer, ean: string, event: ImageEvent) =>
    writeImageEvent(client, S, user, ean, event);

  const effectiveSet = (rows: readonly ImageRow[]): EffectiveImage[] =>
    rows.map((row) => {
      const { humanRejected: _humanRejected, ...image } = effectiveOf(row);
      return image;
    });
  const stateLabel = (row: ImageRow) => {
    const e = effectiveOf(row);
    return e.rejected ? 'REJECTED' : e.selected ? 'SELECTED' : 'AVAILABLE';
  };

  /** Writes the decision of one image, keeping its rights when the caller does not set them. */
  const writeDecision = (
    client: Queryable,
    ean: string,
    user: Reviewer,
    image: { id: string; selected: boolean; position: number | null },
    extra: {
      rejectReason?: string | null;
      rejectNote?: string | null;
      restoredReason?: string | null;
      clearRejection?: boolean;
    } = {}
  ) =>
    client.query(
      `INSERT INTO ${S}.image_decision
         (product_ean, image_id, selected, position, reject_reason, reject_note, restored_reason, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
       ON CONFLICT (product_ean, image_id) DO UPDATE SET
         decided = TRUE, selected = EXCLUDED.selected, position = EXCLUDED.position,
         reject_reason = CASE WHEN $9::boolean OR $5::text IS NOT NULL THEN EXCLUDED.reject_reason ELSE ${S}.image_decision.reject_reason END,
         reject_note = CASE WHEN $9::boolean OR $5::text IS NOT NULL THEN EXCLUDED.reject_note ELSE ${S}.image_decision.reject_note END,
         restored_reason = COALESCE(EXCLUDED.restored_reason, ${S}.image_decision.restored_reason),
         updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [
        ean,
        image.id,
        image.selected,
        image.selected ? image.position : null,
        extra.rejectReason ?? null,
        extra.rejectNote ?? null,
        extra.restoredReason ?? null,
        user.email,
        extra.clearRejection === true,
      ]
    );

  const dropConfirmation = (client: Queryable, ean: string) =>
    client.query(`DELETE FROM ${S}.image_set_confirmation WHERE product_ean = $1`, [ean]);

  /** Renumbers the selected images after one left the set (writes only the decisions that change). */
  async function compactAfterLeaving(
    client: Queryable,
    ean: string,
    user: Reviewer,
    rows: readonly ImageRow[],
    leaving: string
  ) {
    const before = effectiveSet(rows).map((image) =>
      image.id === leaving ? { ...image, selected: false, position: null } : image
    );
    const after = compactPositions(before);
    for (const [index, image] of after.entries()) {
      if (image.id === leaving || !image.selected) continue;
      if (image.position !== before[index]!.position) await writeDecision(client, ean, user, image);
    }
  }

  appkit.server.extend((app) => {
    app.get('/api/products/:ean/images', mayRead, async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      if (!ean.success) return void sendError(res, 400, 'INVALID_EAN');
      try {
        const run = await currentRun(db, results, ean.data);
        await reconcileUploads(db, schemas, ean.data, deps.job.jobId === null ? undefined : runOf);
        res.json(await gallery(db, ean.data, run));
      } catch (error) {
        console.error('Failed to load the images', error);
        sendImageError(res, 500, 'IMAGES_LOAD_FAILED');
      }
    });

    // One atomic save of selection, order, cover and (optionally) the confirmation.
    app.put('/api/products/:ean/images/set', mayAct, async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      const body = SetBody.safeParse(req.body);
      if (!ean.success || !body.success)
        return void sendImageError(res, 400, 'IMAGE_SET_INVALID', { problem: 'MALFORMED' });
      const user = reviewer(req);
      if (!user) return void sendError(res, 401, 'UNIDENTIFIED_USER');
      try {
        const saved = await withLock(db.pool, productKey(schemaName, ean.data), async (client) => {
          const run = await currentRun(client, results, ean.data);
          const last = lastEventOf((await client.query(lastEventQuery(S), [ean.data])).rows);
          if (last !== body.data.expectedEventId) {
            return { stale: await readConflict(client, S, ean.data, body.data.expectedEventId) };
          }
          const state = await loadSetState(client, schemas, ean.data, run);
          const current = effectiveSet(state.images);
          const merged = mergeSet(current, body.data.items);
          if (!merged.ok) return { invalid: { problem: merged.problem, id: merged.id } };
          const checked = validateSet(merged.next, { max: state.rules.maxImages });
          if (!checked.ok) return { invalid: { problem: checked.problem, ...(checked.id ? { id: checked.id } : {}) } };
          if (body.data.confirm && !run) return { invalid: { problem: 'NO_RUN' } };
          for (const item of body.data.items) {
            const next = merged.next.find((image) => image.id === item.id)!;
            await writeDecision(client, ean.data, user, next);
          }
          const ids = (images: readonly EffectiveImage[]) =>
            images
              .filter((image) => image.selected)
              .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
              .map((image) => image.id)
              .join(',');
          const event = await audit(client, user, ean.data, {
            type: 'IMAGE_SET_SAVED',
            field: 'images.set',
            before: ids(current) || null,
            after: ids(merged.next) || null,
            reason: body.data.confirm ? 'confirmed' : null,
            objectKind: 'IMAGE_SET',
            objectId: ean.data,
            runId: run?.runId ?? null,
          });
          if (body.data.confirm && run) {
            await client.query(
              `INSERT INTO ${S}.image_set_confirmation (product_ean, run_id, confirmed_by, confirmed_at, event_id)
               VALUES ($1, $2, $3, NOW(), $4)
               ON CONFLICT (product_ean) DO UPDATE SET run_id = EXCLUDED.run_id, confirmed_by = EXCLUDED.confirmed_by,
                 confirmed_at = EXCLUDED.confirmed_at, event_id = EXCLUDED.event_id`,
              [ean.data, run.runId, user.email, event]
            );
          } else {
            await dropConfirmation(client, ean.data);
          }
          await reopenApproval(client, S, ean.data, user);
          return { body: await gallery(client, ean.data, run) };
        });
        if (saved.stale) return void sendImageConflict(res, 'IMAGE_SET_STALE', saved.stale);
        if (saved.invalid) return void sendImageError(res, 400, 'IMAGE_SET_INVALID', saved.invalid);
        res.json(saved.body);
      } catch (error) {
        console.error('Failed to save the image set', error);
        sendImageError(res, 500, 'IMAGE_SAVE_FAILED');
      }
    });

    const params = (req: { params: Record<string, string | string[] | undefined> }) => ({
      ean: ProductEan.safeParse(req.params.ean),
      id: ImageId.safeParse(req.params.id),
    });

    /** Runs one decision on one image under the product's lock; 404 for an image that is not this product's. */
    async function decide(
      req: Parameters<Parameters<typeof app.post>[1]>[0],
      res: Parameters<Parameters<typeof app.post>[1]>[1],
      work: (
        client: Queryable,
        context: {
          ean: string;
          id: string;
          user: Reviewer;
          run: CurrentRun | undefined;
          rows: ImageRow[];
          row: ImageRow;
        }
      ) => Promise<{ code: 'IMAGE_NOT_REJECTED' } | undefined>
    ) {
      const { ean, id } = params(req);
      const user = reviewer(req);
      if (!ean.success) return void sendError(res, 400, 'INVALID_EAN');
      if (!id.success) return void sendImageError(res, 404, 'IMAGE_NOT_FOUND');
      if (!user) return void sendError(res, 401, 'UNIDENTIFIED_USER');
      try {
        const outcome = await withLock(db.pool, productKey(schemaName, ean.data), async (client) => {
          const run = await currentRun(client, results, ean.data);
          const rows = await loadImageRows(client, schemas, ean.data, run);
          const row = rows.find((item) => item.id === id.data);
          if (!row) return { missing: true as const };
          const problem = await work(client, { ean: ean.data, id: id.data, user, run, rows, row });
          if (problem) return { problem };
          await reopenApproval(client, S, ean.data, user);
          return { body: await gallery(client, ean.data, run) };
        });
        if ('missing' in outcome) return void sendImageError(res, 404, 'IMAGE_NOT_FOUND');
        if ('problem' in outcome && outcome.problem) {
          return void sendImageConflict(res, outcome.problem.code, await readConflict(db, S, ean.data, undefined));
        }
        res.json(outcome.body);
      } catch (error) {
        console.error('Failed to save an image decision', error);
        sendImageError(res, 500, 'IMAGE_SAVE_FAILED');
      }
    }

    app.post('/api/products/:ean/images/:id/reject', mayAct, async (req, res) => {
      const parsed = parseRejection(req.body);
      if (!parsed.ok) return void sendError(res, 400, 'REASON_REQUIRED');
      await decide(req, res, async (client, { ean, id, user, run, rows, row }) => {
        const wasSelected = effectiveOf(row).selected;
        await writeDecision(
          client,
          ean,
          user,
          { id, selected: false, position: null },
          {
            rejectReason: parsed.reasonCode,
            rejectNote: parsed.note,
            clearRejection: true,
          }
        );
        if (wasSelected) {
          await compactAfterLeaving(client, ean, user, rows, id);
          await dropConfirmation(client, ean);
        }
        await audit(client, user, ean, {
          type: 'IMAGE_REJECTED',
          field: 'image.status',
          before: stateLabel(row),
          after: 'REJECTED',
          reason: parsed.note,
          reasonCode: parsed.reasonCode,
          objectKind: 'IMAGE',
          objectId: id,
          runId: run?.runId ?? null,
        });
        return undefined;
      });
    });

    app.post('/api/products/:ean/images/:id/restore', mayAct, async (req, res) => {
      const parsed = parseRestore(req.body);
      if (!parsed.ok) return void sendError(res, 400, 'REASON_REQUIRED');
      await decide(req, res, async (client, { ean, id, user, run, row }) => {
        if (!effectiveOf(row).rejected) return { code: 'IMAGE_NOT_REJECTED' as const };
        await writeDecision(
          client,
          ean,
          user,
          { id, selected: false, position: null },
          {
            restoredReason: parsed.reason,
            clearRejection: true,
          }
        );
        await audit(client, user, ean, {
          type: 'IMAGE_RESTORED',
          field: 'image.status',
          before: 'REJECTED',
          after: 'AVAILABLE',
          reason: parsed.reason,
          objectKind: 'IMAGE',
          objectId: id,
          runId: run?.runId ?? null,
        });
        return undefined;
      });
    });

    app.put('/api/products/:ean/images/:id/rights', mayAct, async (req, res) => {
      const parsed = parseRightsChange(req.body);
      if (!parsed.ok) return void sendImageError(res, 400, 'IMAGE_SET_INVALID', { problem: 'MALFORMED' });
      await decide(req, res, async (client, { ean, id, user, run, row }) => {
        const e = effectiveOf(row);
        // An image the agent proposed keeps what the page showed (the row freezes it: it reads PICKED). An image the agent
        // rejected keeps its rejection: the row carries only the rights (decided = FALSE), and the restore endpoint, with
        // its reason, stays the only way back.
        await client.query(
          `INSERT INTO ${S}.image_decision
             (product_ean, image_id, selected, decided, position, rights_state, rights_by, rights_at, rights_note, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8, $7)
           ON CONFLICT (product_ean, image_id) DO UPDATE SET
             rights_state = EXCLUDED.rights_state, rights_by = EXCLUDED.rights_by, rights_at = NOW(),
             rights_note = EXCLUDED.rights_note, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
          [
            ean,
            id,
            e.selected,
            !e.rejected,
            e.selected ? e.position : null,
            parsed.state satisfies RightsState,
            user.email,
            parsed.note,
          ]
        );
        await audit(client, user, ean, {
          type: 'IMAGE_RIGHTS_CHANGED',
          field: 'image.rights',
          before: e.rights,
          after: parsed.state,
          reason: parsed.note,
          objectKind: 'IMAGE',
          objectId: id,
          runId: run?.runId ?? null,
        });
        return undefined;
      });
    });

    // The original is stored by this server at a content-addressed path (the evidence policy: magic bytes, 10 MB) and
    // normalized by the images job, never in this process.
    app.post('/api/products/:ean/images/uploads', mayAct, async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      if (!ean.success) return void sendError(res, 400, 'INVALID_EAN');
      const user = reviewer(req);
      if (!user) return void sendError(res, 401, 'UNIDENTIFIED_USER');
      const jobId = deps.job.jobId;
      if (jobId === null) return void sendImageError(res, 503, 'IMAGES_JOB_DISABLED');
      const root = deps.manualEvidence.root;
      if (!root) return void sendError(res, 400, 'INVALID_PRODUCT_OR_ATTRIBUTE');
      try {
        const content = await readBody(req, MAX_SCREENSHOT_BYTES);
        if (!content) return void sendError(res, 413, 'SCREENSHOT_TOO_LARGE');
        const extension = detectImage(content);
        if (!extension) return void sendError(res, 415, 'UNSUPPORTED_IMAGE_TYPE');
        const digest = sha256(content);
        const imageId = digest.slice(0, 32);
        const relative = `manual/${ean.data}/images/${digest}.${extension}`;
        const run = await currentRun(db, results, ean.data);
        if (!run) return void sendError(res, 404, 'NOT_FOUND');

        const queued = await withLock(db.pool, productKey(schemaName, ean.data), async (client) => {
          const known = await client.query(
            `SELECT state FROM ${S}.image_upload WHERE product_ean = $1 AND image_id = $2`,
            [ean.data, imageId]
          );
          const state = known.rows[0]?.state;
          if (state === 'PENDING' || state === 'PROCESSING' || state === 'DONE') return { again: state };
          const volume = deps.manualEvidence.volume();
          if (!(await volume.exists(`${root}/${relative}`))) {
            await volume.upload(`${root}/${relative}`, content, { overwrite: false });
          }
          await client.query(
            `INSERT INTO ${S}.image_upload (product_ean, image_id, original_path, created_by, state)
             VALUES ($1, $2, $3, $4, 'PENDING')
             ON CONFLICT (product_ean, image_id) DO UPDATE SET state = 'PENDING', job_run_id = NULL,
               created_by = EXCLUDED.created_by, created_at = NOW()`,
            [ean.data, imageId, relative, user.email]
          );
          await audit(client, user, ean.data, {
            type: 'IMAGE_UPLOADED',
            field: 'image.upload',
            before: null,
            after: imageId,
            objectKind: 'IMAGE',
            objectId: imageId,
            runId: run.runId,
          });
          await reopenApproval(client, S, ean.data, user);
          return { queued: true as const };
        });
        if ('again' in queued) {
          return void res.status(202).json({ imageId, status: queued.again === 'DONE' ? 'READY' : 'PROCESSING' });
        }
        try {
          const jobRunId = await deps.job.runner.start(jobId, { mode: 'uploads', ean: ean.data });
          await db.query(
            `UPDATE ${S}.image_upload SET state = 'PROCESSING', job_run_id = $3 WHERE product_ean = $1 AND image_id = $2`,
            [ean.data, imageId, jobRunId]
          );
        } catch (error) {
          console.error('Failed to start the images job', error);
          await db.query(`UPDATE ${S}.image_upload SET state = 'FAILED' WHERE product_ean = $1 AND image_id = $2`, [
            ean.data,
            imageId,
          ]);
          return void sendImageError(res, 502, 'IMAGE_UPLOAD_FAILED');
        }
        res.status(202).json({ imageId, status: 'PROCESSING' });
      } catch (error) {
        console.error('Failed to store an uploaded image', error);
        sendError(res, 500, 'SCREENSHOT_SAVE_FAILED');
      }
    });

    // The path is read from the row of this product's image, never from the request.
    app.get('/api/products/:ean/images/:id/file/:variant', mayRead, async (req, res) => {
      const { ean, id } = params(req);
      const variant = typeof req.params.variant === 'string' ? req.params.variant : '';
      if (!ean.success || !id.success) return void sendImageError(res, 404, 'IMAGE_NOT_FOUND');
      if (variant === 'original' && !(await can(req, 'review.act'))) {
        return void res
          .status(403)
          .json({ code: 'FORBIDDEN', error: 'Your role does not allow this action.', capability: 'review.act' });
      }
      try {
        const run = await currentRun(db, results, ean.data);
        const row = (await loadImageRows(db, schemas, ean.data, run)).find((item) => item.id === id.data);
        const file = row
          ? resolveVariant({ format: row.format, sha256: row.sha256, ...row.paths }, variant, {
              ean: ean.data,
              imageId: row.id,
            })
          : null;
        if (!row || !file || !row.sha256) return void sendImageError(res, 404, 'IMAGE_NOT_FOUND');
        const bytes = await deps.files.read(file.path);
        if (!bytes) return void sendImageError(res, 404, 'IMAGE_NOT_FOUND');
        const headers = imageFileHeaders(file, row.sha256, bytes.length);
        if (req.headers['if-none-match'] === headers.ETag) {
          res.status(304).set({ ETag: headers.ETag, 'Cache-Control': headers['Cache-Control'] }).end();
          return;
        }
        res.status(200).set(headers);
        res.send(bytes);
      } catch (error) {
        console.error('Failed to serve an image', error);
        sendImageError(res, 500, 'IMAGES_LOAD_FAILED');
      }
    });
  });
}

export { contentTypeOf };
