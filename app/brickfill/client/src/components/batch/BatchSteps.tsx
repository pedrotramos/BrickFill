import { Check } from 'lucide-react';
import { useTranslation } from '../../i18n/react';

/**
 * "1 Eligible · 2 Sample · 3 Release": where the person is in the batch (Goal-Gradient). A reading aid, not
 * navigation: the steps are in order and the server decides when the next one opens.
 */
export function BatchSteps({ step }: { step: 1 | 2 | 3 | 'done' }) {
  const { t } = useTranslation();
  const items = [
    { number: 1, label: t('batch:steps.eligible') },
    { number: 2, label: t('batch:steps.sample') },
    { number: 3, label: t('batch:steps.release') },
  ] as const;
  const current = step === 'done' ? 4 : step;
  return (
    <ol aria-label={t('batch:steps.label')} className="flex items-center gap-2 text-sm" data-testid="batch-steps">
      {items.map((item, index) => {
        const state = item.number < current ? 'complete' : item.number === current ? 'current' : 'upcoming';
        return (
          <li
            aria-current={state === 'current' ? 'step' : undefined}
            className="flex items-center gap-2"
            data-state={state}
            key={item.number}
          >
            {index > 0 ? <span aria-hidden className="h-px w-4 bg-border sm:w-8" /> : null}
            <span
              aria-hidden
              className={`flex size-5 items-center justify-center rounded-full text-xs font-semibold tabular-nums ${
                state === 'current'
                  ? 'bg-primary text-primary-foreground'
                  : state === 'complete'
                    ? 'bg-success-soft text-success'
                    : 'border text-muted-foreground'
              }`}
            >
              {state === 'complete' ? <Check className="h-3 w-3" /> : item.number}
            </span>
            <span
              className={`${state === 'current' ? 'font-semibold' : 'text-muted-foreground'} ${state === 'current' ? '' : 'hidden sm:inline'}`}
            >
              {item.label}
            </span>
            {state !== 'upcoming' ? (
              <span className="sr-only">
                {state === 'current' ? t('batch:steps.current') : t('batch:steps.complete')}
              </span>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
