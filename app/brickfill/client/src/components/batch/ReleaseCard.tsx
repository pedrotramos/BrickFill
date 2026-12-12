import { useState } from 'react';
import { Link } from 'react-router';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
} from '@databricks/appkit-ui/react';
import { CircleCheck, Lock, LockOpen, TriangleAlert } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { formatNumber } from '../../lib/formatters';
import { groupDropped, progressOf, releaseLock, ruleIdOf, type Batch } from '../../lib/batch';
import type { Released } from '../../lib/batch-api';
import { StepFrame, type StepState } from './StepFrame';
import type { Busy, ReleaseNotice } from './use-batch-flow';

function Changed({
  notice,
  count,
  onReview,
}: {
  notice: Extract<ReleaseNotice, { kind: 'changed' }>;
  count: number;
  onReview: () => void;
}) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? 'en';
  const groups = groupDropped(notice.dropped);
  return (
    <div
      className="space-y-3 rounded-lg border border-warning/40 bg-warning-soft px-4 py-3"
      data-testid="batch-changed"
      role="alert"
    >
      <div className="flex items-start gap-2.5">
        <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        <div className="space-y-1">
          <p className="text-sm font-semibold text-warning">{t('batch:release.changed.title')}</p>
          <p className="text-sm">
            {t('batch:release.changed.description', { count: notice.dropped.length })}{' '}
            {t('batch:release.changed.now', { count })}
          </p>
        </div>
      </div>
      {groups.length > 0 ? (
        <ul className="space-y-1 pl-6 text-sm" data-testid="batch-changed-reasons">
          {groups.map((group) => (
            <li className="flex gap-2" key={group.reason}>
              <span className="w-8 shrink-0 text-right font-semibold tabular-nums">
                {formatNumber(group.count, language)}
              </span>
              <span>
                {i18n.exists(`batch:eligible.reason.${group.reason}`)
                  ? t(`batch:eligible.reason.${group.reason}`)
                  : t('batch:eligible.reason.unknown')}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <Button data-testid="batch-changed-review" size="sm" variant="outline" onClick={onReview}>
        {t('batch:release.changed.review')}
      </Button>
    </div>
  );
}

export function ReleaseCard({
  state,
  batch,
  plannedCount,
  email,
  busy,
  error,
  notice,
  released,
  onRelease,
  onRedraw,
  onStartOver,
}: {
  state: StepState;
  batch: Batch | null;
  /** Products a batch drawn now would hold: the count the button shows before a batch exists. */
  plannedCount: number | null;
  email: string;
  busy: Busy;
  error: string | null;
  notice: ReleaseNotice | null;
  released: Released | null;
  onRelease: () => Promise<boolean>;
  onRedraw: () => void;
  onStartOver: () => void;
}) {
  const { t } = useTranslation();
  const [asking, setAsking] = useState(false);
  const releasing = busy === 'release';

  // released: the batch is done, and the card says exactly what was recorded
  if (batch?.state === 'RELEASED') {
    const approved = released?.approved ?? batch.size;
    const who = released?.releasedBy ?? batch.releasedBy ?? email;
    return (
      <StepFrame
        id="batch-step-release"
        number={3}
        state="done"
        testId="batch-release"
        title={t('batch:release.heading')}
      >
        <div className="space-y-4" data-testid="batch-released">
          <div className="flex items-start gap-3">
            <CircleCheck aria-hidden className="mt-0.5 h-6 w-6 shrink-0 text-success" />
            <div className="space-y-1">
              <p className="text-lg font-semibold" data-testid="batch-released-title">
                {t('batch:release.done.title', { count: approved })}
              </p>
              <p className="text-sm text-muted-foreground">
                {t('batch:release.done.description', { rule: released?.ruleId || ruleIdOf(batch), user: who })}
              </p>
              <p className="text-sm text-muted-foreground">{t('batch:release.notPublished')}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild className="touch-min">
              <Link data-testid="batch-released-queue" to="/review">
                {t('batch:backToQueue')}
              </Link>
            </Button>
            <Button asChild className="touch-min" variant="outline">
              <Link to="/audit">{t('batch:release.done.audit')}</Link>
            </Button>
            <Button className="touch-min" data-testid="batch-another" variant="ghost" onClick={onStartOver}>
              {t('batch:release.done.another')}
            </Button>
          </div>
        </div>
      </StepFrame>
    );
  }

  const count = batch ? batch.size : plannedCount;
  const lock = batch ? releaseLock(batch) : { locked: true, reason: null };
  const progress = batch ? progressOf(batch) : null;
  const lockedText = batch
    ? t(`batch:release.locked.${lock.reason ?? 'SAMPLE_INCOMPLETE'}`, {
        remaining: progress?.remaining ?? 0,
        total: progress?.total ?? 0,
        defects: progress?.defects ?? 0,
        max: progress?.maxDefects ?? 0,
      })
    : t('batch:release.locked.notDrawn');
  const tooSmall = notice?.kind === 'too_small' || lock.reason === 'SAMPLE_TOO_SMALL';

  const confirm = async () => {
    const done = await onRelease();
    setAsking(false);
    return done;
  };

  return (
    <StepFrame
      id="batch-step-release"
      number={3}
      state={state}
      testId="batch-release"
      title={t('batch:release.heading')}
    >
      <div className="space-y-4">
        {notice?.kind === 'changed' && batch ? (
          <Changed count={batch.size} notice={notice} onReview={() => setAsking(true)} />
        ) : null}
        {notice?.kind === 'closed' ? (
          <p className="text-sm text-muted-foreground" data-testid="batch-closed" role="alert">
            {t('batch:release.closed')}
          </p>
        ) : null}
        {notice?.kind === 'too_small' ? (
          <div
            className="space-y-3 rounded-lg border border-warning/40 bg-warning-soft px-4 py-3"
            data-testid="batch-too-small"
            role="alert"
          >
            <div className="flex items-start gap-2.5">
              <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
              <div className="space-y-0.5">
                <p className="text-sm font-semibold text-warning">{t('batch:release.tooSmall.title')}</p>
                <p className="text-sm">{t('batch:release.tooSmall.description')}</p>
              </div>
            </div>
          </div>
        ) : null}

        <div
          className={`flex items-start gap-2.5 text-sm ${lock.locked ? 'text-muted-foreground' : 'text-success'}`}
          data-testid="batch-lock"
          data-locked={lock.locked ? 'true' : 'false'}
          id="batch-lock-text"
        >
          {lock.locked ? (
            <Lock aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <LockOpen aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <p>
            {lock.locked
              ? lockedText
              : t('batch:release.ready', { defects: progress?.defects ?? 0, max: progress?.maxDefects ?? 0 })}
          </p>
        </div>

        {error ? (
          <p className="text-sm text-destructive" data-testid="batch-release-error" role="alert">
            {error}
          </p>
        ) : null}

        {count && count > 0 ? (
          <div className="space-y-2">
            {tooSmall && batch ? (
              <Button className="touch-min" data-testid="batch-redraw" onClick={onRedraw}>
                {t('batch:release.tooSmall.action')}
              </Button>
            ) : (
              <Button
                aria-describedby="batch-lock-text"
                aria-disabled={lock.locked || releasing}
                className="touch-min"
                data-testid="batch-release-button"
                size="lg"
                variant={lock.locked ? 'outline' : 'default'}
                onClick={() => {
                  if (!lock.locked && !releasing) setAsking(true);
                }}
              >
                {t('batch:release.button', { count })}
              </Button>
            )}
            <p className="text-xs text-muted-foreground">
              {batch ? t('batch:release.recorded', { count: progress?.total ?? 0 }) : t('batch:release.notPublished')}
            </p>
          </div>
        ) : null}
      </div>

      {batch ? (
        <AlertDialog open={asking} onOpenChange={(next) => !releasing && setAsking(next)}>
          <AlertDialogContent data-testid="batch-confirm">
            <AlertDialogHeader>
              <AlertDialogTitle>{t('batch:release.confirm.title', { count: batch.size })}</AlertDialogTitle>
              <AlertDialogDescription>{t('batch:release.confirm.description')}</AlertDialogDescription>
            </AlertDialogHeader>
            <dl className="space-y-3 rounded-lg border bg-muted/40 px-4 py-3 text-sm" data-testid="batch-confirm-facts">
              <div className="space-y-0.5">
                <dt className="font-medium">{t('batch:release.confirm.rule')}</dt>
                <dd className="text-muted-foreground">
                  {t('batch:release.confirm.ruleText', { rule: ruleIdOf(batch) })}
                </dd>
              </div>
              <div className="space-y-0.5">
                <dt className="font-medium">{t('batch:release.confirm.sample')}</dt>
                <dd className="text-muted-foreground tabular-nums">
                  {t('batch:release.confirm.sampleText', {
                    judged: progress?.reviewed ?? 0,
                    total: progress?.total ?? 0,
                    defects: progress?.defects ?? 0,
                    max: progress?.maxDefects ?? 0,
                  })}
                </dd>
              </div>
              <div className="space-y-0.5">
                <dt className="font-medium">{t('batch:release.confirm.who')}</dt>
                <dd className="text-muted-foreground">{email}</dd>
              </div>
            </dl>
            <p className="text-xs text-muted-foreground">{t('batch:release.notPublished')}</p>
            <AlertDialogFooter>
              <AlertDialogCancel autoFocus data-testid="batch-confirm-cancel" disabled={releasing}>
                {t('common:actions.cancel')}
              </AlertDialogCancel>
              <AlertDialogAction
                data-testid="batch-confirm-approve"
                disabled={releasing}
                onClick={(event) => {
                  // the dialog stays open while the server works, and closes on its answer
                  event.preventDefault();
                  void confirm();
                }}
              >
                {releasing
                  ? t('batch:release.confirm.working')
                  : t('batch:release.confirm.action', { count: batch.size })}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </StepFrame>
  );
}
