import type { ReactNode } from 'react';
import { Check } from 'lucide-react';

export type StepState = 'active' | 'done' | 'upcoming';

/**
 * One of the three steps of the batch (Common Region): a bordered card with its number, its title and what it says
 * about itself on the right (counts, progress). The live step reads at full strength and the next one is quieter
 * (Selective Attention); every step stays on the page, so the person always sees what is ahead.
 */
export function StepFrame({
  id,
  number,
  state,
  title,
  aside,
  children,
  testId,
}: {
  id: string;
  number: number;
  state: StepState;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  testId: string;
}) {
  return (
    <section
      aria-labelledby={id}
      className={`rounded-xl border bg-card ${state === 'upcoming' ? 'bg-muted/30' : ''}`}
      data-state={state}
      data-testid={testId}
    >
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden
            className={`flex size-7 shrink-0 items-center justify-center rounded-full text-sm font-semibold tabular-nums ${
              state === 'active'
                ? 'bg-primary text-primary-foreground'
                : state === 'done'
                  ? 'bg-success-soft text-success'
                  : 'border bg-background text-muted-foreground'
            }`}
          >
            {state === 'done' ? <Check className="h-4 w-4" /> : number}
          </span>
          <h2 className={`text-base font-semibold ${state === 'upcoming' ? 'text-muted-foreground' : ''}`} id={id}>
            {title}
          </h2>
        </div>
        {aside ? <div className="text-sm text-muted-foreground">{aside}</div> : null}
      </header>
      <div className="px-4 py-4 sm:px-6 sm:py-5">{children}</div>
    </section>
  );
}
