import type { ReactNode } from 'react';
import { Check } from 'lucide-react';

/**
 * A checkbox people can hit with a finger: the real input covers the whole label (so the touch target is the label,
 * at least 44 x 44 on touch) and is see-through, while a small box beside the text shows its state. Keyboard focus,
 * `checked` and `disabled` come from the input through `peer-*` styles, so the box never disagrees with it.
 */
export function CheckField({
  checked,
  onChange,
  children,
  ariaLabel,
  testId,
  className = '',
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children?: ReactNode;
  ariaLabel?: string;
  testId?: string;
  className?: string;
}) {
  return (
    <label className={`touch-min relative flex items-center gap-2 ${className}`.trim()}>
      <input
        aria-label={ariaLabel}
        checked={checked}
        className="peer absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
        data-testid={testId}
        type="checkbox"
        onChange={(event) => onChange(event.target.checked)}
      />
      <span
        aria-hidden
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border border-input bg-background text-primary-foreground peer-checked:border-primary peer-checked:bg-primary peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-disabled:opacity-50 [&>svg]:hidden peer-checked:[&>svg]:block"
      >
        <Check className="h-3 w-3" strokeWidth={3} />
      </span>
      {children}
    </label>
  );
}
