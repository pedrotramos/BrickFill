import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ENRICHMENT_ERRORS, EnrichmentError, sendEnrichmentError } from './errors';

const LOCALES = ['en', 'pt-BR', 'es'] as const;
const strings = (locale: string) =>
  JSON.parse(
    readFileSync(join(__dirname, '..', '..', 'client', 'src', 'i18n', 'locales', locale, 'errors.json'), 'utf8')
  ) as Record<string, string>;

describe('enrichment error codes', () => {
  it('every code has text in en, pt-BR and es (SIGNALS_UNAVAILABLE belongs to the catalog list, not to this task)', () => {
    for (const locale of LOCALES) {
      const known = strings(locale);
      for (const code of Object.keys(ENRICHMENT_ERRORS).filter((c) => c !== 'SIGNALS_UNAVAILABLE')) {
        expect(known[code], `${locale}: ${code}`).toBeTypeOf('string');
        expect(known[code]!.length, `${locale}: ${code}`).toBeGreaterThan(10);
      }
    }
  });

  it('answers { code, error } plus the extra fields, taking the text of the shared registry for the shared codes', () => {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    sendEnrichmentError(res as never, 409, 'PLAN_STALE', { conflict: { changes: [] } });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      code: 'PLAN_STALE',
      error: ENRICHMENT_ERRORS.PLAN_STALE,
      conflict: { changes: [] },
    });
    sendEnrichmentError(res as never, 503, 'ENRICHMENT_DISABLED');
    expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'ENRICHMENT_DISABLED' }));
    expect(new EnrichmentError(404, 'RUN_NOT_FOUND')).toMatchObject({ status: 404, code: 'RUN_NOT_FOUND' });
  });
});
