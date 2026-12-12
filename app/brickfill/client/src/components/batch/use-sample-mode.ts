import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from '../../lib/api-errors';
import { nextToJudge, progressOf, samplePhase, type Batch, type SampleItem } from '../../lib/batch';
import { judgeProduct, readBatch, type VerdictInput } from '../../lib/batch-api';

/**
 * Sample mode of the one review workstation (ui-spec §4.7): the product on screen is judged for its batch, and the
 * only decisions are Pass and Defect. The batch is read once per product opened; each verdict answers with the
 * batch as the server now has it, so the counters are the server's, not the page's.
 */
export function useSampleMode(batchId: string | null, ean: string) {
  const [batch, setBatch] = useState<Batch | null>(null);
  const [status, setStatus] = useState<'off' | 'loading' | 'ready' | 'error'>(batchId ? 'loading' : 'off');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [justJudged, setJustJudged] = useState<SampleItem['verdict']>(null);
  const [attempt, setAttempt] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!batchId) return;
    const controller = new AbortController();
    setStatus('loading');
    readBatch(batchId, { signal: controller.signal })
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setBatch(loaded);
        setStatus('ready');
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(errorText(error, 'errors:BATCH_FAILED'));
        setStatus('error');
      });
    return () => controller.abort();
  }, [batchId, attempt]);

  const judge = useCallback(
    async (input: VerdictInput): Promise<boolean> => {
      if (!batchId || saving) return false;
      setSaving(true);
      setSaveError(null);
      try {
        const updated = await judgeProduct(batchId, ean, input);
        if (!mounted.current) return false;
        setBatch(updated);
        setJustJudged(input.verdict);
        return true;
      } catch (error) {
        if (mounted.current) setSaveError(errorText(error, 'errors:BATCH_FAILED'));
        return false;
      } finally {
        if (mounted.current) setSaving(false);
      }
    },
    [batchId, ean, saving]
  );

  const item = batch?.sample.find((candidate) => candidate.ean === ean) ?? null;
  const index = batch ? batch.sample.findIndex((candidate) => candidate.ean === ean) : -1;
  const progress = batch ? progressOf(batch) : null;
  return {
    enabled: batchId !== null,
    batchId,
    status,
    loadError,
    retry: () => setAttempt((count) => count + 1),
    batch,
    item,
    /** 1-based place of this product in the sample. */
    position: index >= 0 ? index + 1 : null,
    progress,
    phase: progress ? samplePhase(progress) : null,
    next: batch ? nextToJudge(batch.sample, ean) : null,
    closed: batch !== null && batch.state !== 'SAMPLING' && batch.state !== 'BLOCKED',
    notInSample: status === 'ready' && batch !== null && item === null,
    saving,
    saveError,
    /** The verdict given in this visit, for the "Marked as…" row (a verdict from an earlier visit shows the buttons). */
    justJudged,
    judge,
    again: () => setJustJudged(null),
  };
}

export type SampleMode = ReturnType<typeof useSampleMode>;
