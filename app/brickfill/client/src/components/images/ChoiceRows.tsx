import { useRef, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import { TOUCH_BUTTON } from './touch';

export interface Choice<T extends string> {
  value: T;
  label: ReactNode;
  testId?: string;
}

/**
 * A radio group whose options are whole rows (or segments) of at least 44 px: arrows move and select, one stop in the
 * tab order. Used for the reject reasons and the storefront layouts, where a 16 px radio would be a poor target.
 */
export function ChoiceRows<T extends string>({
  label,
  value,
  choices,
  onChange,
  layout = 'rows',
  className = '',
}: {
  label: string;
  value: T | null;
  choices: Choice<T>[];
  onChange: (value: T) => void;
  layout?: 'rows' | 'segments';
  className?: string;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const tabbable = Math.max(
    0,
    choices.findIndex((choice) => choice.value === value)
  );
  const move = (from: number, delta: number) => {
    const next = (from + delta + choices.length) % choices.length;
    onChange(choices[next]!.value);
    refs.current[next]?.focus();
  };
  return (
    <div
      aria-label={label}
      className={
        layout === 'rows'
          ? `flex flex-col gap-1 ${className}`
          : `inline-flex rounded-lg border bg-muted/40 p-0.5 ${className}`
      }
      role="radiogroup"
    >
      {choices.map((choice, index) => {
        const checked = choice.value === value;
        return (
          <button
            aria-checked={checked}
            className={`${TOUCH_BUTTON} flex min-h-11 items-center gap-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              layout === 'rows'
                ? `w-full rounded-md border px-3 text-left hover:bg-muted/60 ${checked ? 'border-ring bg-muted/50 font-medium' : 'border-transparent'}`
                : `justify-center rounded-md px-3 ${checked ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground hover:text-foreground'}`
            }`}
            data-testid={choice.testId}
            key={choice.value}
            ref={(node) => {
              refs.current[index] = node;
            }}
            role="radio"
            tabIndex={index === tabbable ? 0 : -1}
            type="button"
            onClick={() => onChange(choice.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
                event.preventDefault();
                move(index, 1);
              } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
                event.preventDefault();
                move(index, -1);
              }
            }}
          >
            {layout === 'rows' ? (
              <span
                aria-hidden
                className={`grid size-5 shrink-0 place-items-center rounded-full border ${checked ? 'border-primary bg-primary text-primary-foreground' : ''}`}
              >
                {checked ? <Check className="size-3" /> : null}
              </span>
            ) : null}
            {choice.label}
          </button>
        );
      })}
    </div>
  );
}
