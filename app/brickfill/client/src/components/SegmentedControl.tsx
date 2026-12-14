import type { ReactNode } from 'react';
import { ToggleGroup, ToggleGroupItem } from '@databricks/appkit-ui/react';

export interface SegmentedOption<V extends string> {
  value: V;
  label: ReactNode;
  testId?: string;
}

/*
 * One joined control for mutually exclusive options of one set (a filter: who, which stage): the options touch, the
 * group draws the one border and dividers, one option is selected. Radix's ToggleGroup gives it the roving focus (a
 * Tab enters on the selected option, the arrows move through the rest) and the group semantics, so none of that is
 * rebuilt here. Selected is told by a fill (--accent), a heavier weight and an inset --primary edge: not by color
 * alone. Options share the width equally, each at least as wide as its longest word (a longer language, 390px), and wrap the rest, and
 * are 44px tall under a coarse pointer. Use it only where the options are exclusive filters of one set; a list of
 * choices that is a form value stays a radio group, and navigation stays tabs (docs/ui.md "Segmented control").
 */
export function SegmentedControl<V extends string>({
  label,
  value,
  onChange,
  options,
  testId,
  className = '',
}: {
  /** The accessible name of the group (its visible heading is the caller's). */
  label: string;
  value: V;
  onChange: (value: V) => void;
  options: readonly SegmentedOption<V>[];
  testId?: string;
  className?: string;
}) {
  return (
    <ToggleGroup
      aria-label={label}
      className={`inline-grid w-full auto-cols-[minmax(min-content,1fr)] grid-flow-col items-stretch gap-0 rounded-md border border-input sm:w-fit ${className}`}
      data-testid={testId}
      type="single"
      value={value}
      onValueChange={(next) => {
        // pressing the chosen option again would clear the group: a filter always has one choice
        if (next) onChange(next as V);
      }}
    >
      {options.map((option) => (
        <ToggleGroupItem
          className="h-9 rounded-none px-3 text-center leading-tight font-medium whitespace-normal not-first:border-l not-first:border-input first:rounded-l-[5px] last:rounded-r-[5px] data-[state=on]:bg-accent data-[state=on]:font-semibold data-[state=on]:text-accent-foreground data-[state=on]:shadow-[inset_0_0_0_2px_var(--primary)] data-[state=on]:hover:bg-accent [@media(pointer:coarse)]:min-h-11"
          data-testid={option.testId}
          key={option.value}
          value={option.value}
        >
          {option.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
