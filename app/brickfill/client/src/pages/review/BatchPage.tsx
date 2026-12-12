import { useMemo } from 'react';
import { Link } from 'react-router';
import { Button, Skeleton } from '@databricks/appkit-ui/react';
import { ArrowLeft, ShieldCheck } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { PageHeader } from '../../components/PageHeader';
import { BatchSteps } from '../../components/batch/BatchSteps';
import { EligibilityCard } from '../../components/batch/EligibilityCard';
import { ReleaseCard } from '../../components/batch/ReleaseCard';
import { SampleCard } from '../../components/batch/SampleCard';
import type { StepState } from '../../components/batch/StepFrame';
import { useBatchAccess } from '../../components/batch/use-batch-access';
import { useBatchFlow } from '../../components/batch/use-batch-flow';
import { useCatalogQuery } from '../../lib/catalog-query';
import { stepOf } from '../../lib/batch';
import { categoryOptions, type CategoryTreeRow } from '../../lib/category-tree';

const NO_PARAMETERS = {};

/** Who may use the screen, and why not: the explanation takes the place of the steps, with nothing behind it. */
function NoAccess({
  reason,
  roles,
  onRetry,
}: {
  reason: 'failed' | 'feature-off' | 'no-role';
  roles: string[];
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const isAdmin = roles.includes('ADMIN');
  const title =
    reason === 'feature-off'
      ? t('batch:access.offTitle')
      : reason === 'failed'
        ? t('batch:access.failedTitle')
        : t('batch:access.title');
  const text =
    reason === 'failed'
      ? t('batch:access.failed')
      : reason === 'feature-off'
        ? isAdmin
          ? t('batch:access.offAdmin')
          : t('batch:access.disabled')
        : roles.length > 0
          ? t('batch:access.requester', { roles: roles.join(', ') })
          : t('batch:access.unknown');
  return (
    <div className="space-y-3 rounded-xl border bg-card px-6 py-6" data-reason={reason} data-testid="batch-no-access">
      <div className="flex items-start gap-3">
        <ShieldCheck aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
        <div className="space-y-1">
          <h2 className="text-base font-semibold">{title}</h2>
          <p className="max-w-2xl text-sm text-muted-foreground">{text}</p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2 pl-8">
        {reason === 'failed' ? (
          <Button className="touch-min" data-testid="batch-access-retry" onClick={onRetry}>
            {t('common:actions.retry')}
          </Button>
        ) : (
          <Button asChild className="touch-min">
            <Link to="/review">{t('batch:backToQueue')}</Link>
          </Button>
        )}
        {reason === 'feature-off' && isAdmin ? (
          <Button asChild className="touch-min" variant="outline">
            <Link data-testid="batch-open-rules" to="/rules">
              {t('batch:access.rules')}
            </Link>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Guarded batch approval (ui-spec §4.7): the one place where many products are approved at once. Three steps on one
 * page: who qualifies and why the rest do not; the sample the server drew, judged product by product in the review
 * workstation; and the release, locked until the sample is complete with defects within the limit, whose button says the
 * exact number and whose confirmation restates the rule. There is no control to pick the products: the server
 * decides who is in the batch, and the only way to approve is through the sample.
 */
export function BatchPage() {
  const { t } = useTranslation();
  const access = useBatchAccess();
  return (
    <div className="mx-auto w-full max-w-5xl space-y-6" data-testid="page-batch">
      <PageHeader
        actions={
          <Button asChild className="touch-min" variant="outline">
            <Link data-testid="batch-back" to="/review">
              <ArrowLeft aria-hidden className="mr-1.5 h-4 w-4" />
              {t('batch:backToQueue')}
            </Link>
          </Button>
        }
        description={t('batch:description')}
        title={t('batch:title')}
      />
      {access.availability === 'loading' ? (
        <div className="space-y-3" data-testid="batch-loading" role="status">
          <span className="sr-only">{t('batch:loading')}</span>
          <Skeleton className="h-40" />
          <Skeleton className="h-32" />
        </div>
      ) : access.availability === 'allowed' ? (
        // mounted only once the person is known to be allowed: nothing of the workflow is read or drawn before that
        <BatchWorkflow email={access.email} />
      ) : (
        <NoAccess reason={access.availability} roles={access.roles} onRetry={access.retry} />
      )}
    </div>
  );
}

function BatchWorkflow({ email }: { email: string }) {
  const { t } = useTranslation();
  const flow = useBatchFlow();
  const tree = useCatalogQuery('category_tree', NO_PARAMETERS);
  const categories = useMemo(() => categoryOptions((tree.data ?? []) as CategoryTreeRow[], 'category'), [tree.data]);

  const batch = flow.batch.status === 'ready' ? flow.batch.data : null;
  const step = stepOf(batch);
  const stateOf = (number: 1 | 2 | 3): StepState =>
    step === 'done' || number < step ? 'done' : number === step ? 'active' : 'upcoming';
  const eligibility = flow.eligibility.status === 'ready' ? flow.eligibility.data : null;

  if (flow.batch.status === 'loading') {
    return (
      <div className="space-y-3" data-testid="batch-loading" role="status">
        <span className="sr-only">{t('batch:loading')}</span>
        <Skeleton className="h-40" />
        <Skeleton className="h-32" />
      </div>
    );
  }
  if (flow.batch.status === 'error') {
    return (
      <div className="space-y-3 rounded-xl border bg-danger-soft px-6 py-5" data-testid="batch-error" role="alert">
        <p className="text-sm font-semibold text-destructive">{t('batch:mode.loadFailed')}</p>
        <p className="text-sm text-muted-foreground">{flow.batch.message}</p>
        <Button variant="outline" onClick={flow.retry}>
          {t('common:actions.retry')}
        </Button>
      </div>
    );
  }
  return (
    <>
      <BatchSteps step={step} />
      {flow.cancelled ? (
        <p className="rounded-lg border bg-muted/40 px-4 py-3 text-sm" data-testid="batch-cancelled" role="status">
          {t('batch:sample.cancelled')}
        </p>
      ) : null}
      <div className="space-y-4">
        <EligibilityCard
          busy={flow.busy}
          categories={categories}
          category={flow.category}
          categoriesFailed={tree.error !== null}
          eligibility={flow.eligibility}
          error={flow.actionError}
          openBatch={flow.openBatch ?? (batch?.state === 'RELEASED' ? batch : null)}
          resumed={flow.resumed}
          state={stateOf(1)}
          onCategory={flow.chooseCategory}
          onDraw={() => void flow.draw()}
          onRetry={flow.retry}
        />
        <SampleCard
          batch={batch}
          busy={flow.busy}
          plannedSize={eligibility && eligibility.eligible > 0 ? eligibility.sampleSize : null}
          state={stateOf(2)}
          onCancel={() => void flow.cancel()}
        />
        <ReleaseCard
          batch={batch}
          busy={flow.busy}
          email={email}
          error={batch ? flow.actionError : null}
          notice={flow.notice}
          plannedCount={eligibility && eligibility.eligible > 0 ? eligibility.eligible : null}
          released={flow.released}
          state={stateOf(3)}
          onRedraw={() => void flow.redraw()}
          onRelease={flow.release}
          onStartOver={flow.startOver}
        />
      </div>
    </>
  );
}
