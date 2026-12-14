import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from '../../i18n/react';
import { errorText } from '../../lib/api-errors';
import { useAppConfig } from '../../lib/app-config';
import { evidenceFileUrl, recapturePilotPath } from '../../lib/evidence';
import type { RecaptureEvidence } from './attribute-views';

/**
 * An evidence recapture opened from its notebook (`?evidence_run=<id>`): the captured evidence shown beside the
 * product without publishing or replacing anything. Same contract as the 0.4 product page; the manifest is read
 * from the evidence Volume and must belong to this product and run.
 */
export function useRecapture(ean: string, runId: string, reload: number) {
  const { t } = useTranslation();
  const { evidenceRoot } = useAppConfig();
  // what is wrong with the request itself needs no fetch: it is known from the id and the configured root
  const target = useMemo(() => {
    if (!runId) return { path: null, problem: null };
    if (!/^[0-9a-f-]{36}$/i.test(runId)) return { path: null, problem: 'product:recapture.invalidId' };
    // the evidence root comes with /api/config: wait for it (undefined), fail without one (null)
    if (evidenceRoot === undefined) return { path: null, problem: null };
    const path = recapturePilotPath(evidenceRoot, runId);
    return path ? { path, problem: null } : { path: null, problem: 'product:recapture.loadFailed' };
  }, [runId, evidenceRoot]);
  const requestKey = `${ean}|${runId}|${reload}`;
  const [answer, setAnswer] = useState<{
    key: string;
    recapture: RecaptureEvidence | null;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (!target.path) return;
    const controller = new AbortController();
    void fetch(evidenceFileUrl(target.path), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(t('product:recapture.loadFailed'));
        const payload = (await response.json()) as RecaptureEvidence;
        if (payload.capture_mode !== 'PILOT' || payload.ean !== ean || payload.capture_run_id !== runId) {
          throw new Error(t('product:recapture.mismatch'));
        }
        setAnswer({ key: requestKey, recapture: payload, error: null });
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) {
          setAnswer({ key: requestKey, recapture: null, error: errorText(failure, 'product:recapture.loadFailed') });
        }
      });
    return () => controller.abort();
  }, [target.path, ean, runId, requestKey, t]);

  const current = answer?.key === requestKey ? answer : null;
  return {
    recapture: current?.recapture ?? null,
    error: target.problem ? t(target.problem) : (current?.error ?? null),
    loading: Boolean(runId) && !target.problem && !current,
  };
}
