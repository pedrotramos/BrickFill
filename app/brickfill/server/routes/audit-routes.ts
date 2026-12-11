import type { Application, Request, Response } from 'express';
import { readAppSchema } from '../app-config';
import { canExportAudit } from '../audit/admin-gate';
import { sendAuditError } from '../audit/errors';
import { auditEvent, encodeCursor, eventLogQuery, PAGE_SIZE, parseAuditFilters } from '../audit/event-log';
import { EXPORT_CAP, EXPORT_FORMATS, exceedsCap, writeExport, type ExportFormat } from '../audit/export';
import { sendError } from '../http-errors';
import { reviewer } from '../identity';
import type { Queryable } from '../lakebase-lock';

interface AppKitWithLakebase {
  lakebase: Queryable;
  server: { extend(fn: (app: Application) => void): void };
}

/**
 * The unified event log (design 4.6), read-only:
 * - GET /api/audit?actorType&q&from&to&action&object&cursor: 50 events per page, newest first, `nextCursor` while
 *   there are more. Any signed-in user (audit.read is in every role).
 * - GET /api/audit/export?format=csv|jsonl (+ the same filters): ADMIN only, streamed, at most 100,000 rows;
 *   `X-Export-Truncated: true` when more matched.
 */
export function setupAuditRoutes(appkit: AppKitWithLakebase, env: NodeJS.ProcessEnv = process.env): void {
  const S = readAppSchema(env).sql;
  const db = appkit.lakebase;

  appkit.server.extend((app) => {
    app.get('/api/audit', async (req: Request, res: Response) => {
      if (!reviewer(req, env)) return sendError(res, 401, 'UNIDENTIFIED_USER');
      const parsed = parseAuditFilters(req.query as Record<string, unknown>);
      if ('error' in parsed) return sendAuditError(res, 400, 'INVALID_AUDIT_QUERY', parsed.error);
      try {
        const query = eventLogQuery(S, parsed.filters, PAGE_SIZE + 1);
        const { rows } = await db.query(query.text, query.params);
        const page = rows.slice(0, PAGE_SIZE);
        const last = page[page.length - 1];
        res.json({
          events: page.map(auditEvent),
          nextCursor:
            rows.length > PAGE_SIZE && last
              ? encodeCursor({ at: String(last.at_text), eventId: String(last.event_id) })
              : null,
        });
      } catch (error) {
        console.error('[audit] list failed', (error as Error).message);
        sendAuditError(res, 500, 'AUDIT_LOAD_FAILED');
      }
    });

    app.get('/api/audit/export', async (req: Request, res: Response) => {
      const user = reviewer(req, env);
      if (!user) return sendError(res, 401, 'UNIDENTIFIED_USER');
      if (!(await canExportAudit(db, S, user))) return sendAuditError(res, 403, 'AUDIT_EXPORT_FORBIDDEN');
      const format = req.query.format;
      if (typeof format !== 'string' || !(EXPORT_FORMATS as readonly string[]).includes(format)) {
        return sendAuditError(res, 400, 'INVALID_AUDIT_QUERY', 'format must be csv or jsonl');
      }
      const parsed = parseAuditFilters(req.query as Record<string, unknown>);
      if ('error' in parsed) return sendAuditError(res, 400, 'INVALID_AUDIT_QUERY', parsed.error);
      try {
        const truncated = await exceedsCap(db, S, parsed.filters);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        res.setHeader(
          'Content-Type',
          format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8'
        );
        res.setHeader('Content-Disposition', `attachment; filename="brickfill-audit-${stamp}.${format}"`);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Export-Limit', String(EXPORT_CAP));
        res.setHeader('X-Export-Truncated', String(truncated));
        // a client that goes away stops the export instead of leaving it waiting for a drain that never comes
        let closed = false;
        res.once('close', () => {
          closed = true;
        });
        await writeExport(db, S, parsed.filters, format as ExportFormat, {
          write: (chunk) => {
            if (closed) throw new Error('the client closed the download');
            return res.write(chunk);
          },
          drain: () =>
            new Promise<void>((resolve) => {
              res.once('drain', () => resolve());
              res.once('close', () => resolve());
            }),
        });
        res.end();
      } catch (error) {
        console.error('[audit] export failed', (error as Error).message);
        // once the body has started, the only honest signal left is a broken download
        if (res.headersSent) res.destroy();
        else sendAuditError(res, 500, 'AUDIT_EXPORT_FAILED');
      }
    });
  });
}
