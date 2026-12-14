/**
 * A thin meter with an accessible name and, optionally, a mark where an alert starts. The fill is a tone (not a color
 * alone): the number beside it always says the same thing.
 */
export function Meter({
  label,
  value,
  max,
  tone = 'ok',
  mark,
  testId,
}: {
  label: string;
  /** Percent filled, 0-100. */
  value: number;
  max?: number;
  tone?: 'ok' | 'alert' | 'exhausted';
  /** Percent where an alert starts, drawn as a tick. */
  mark?: number | null;
  testId?: string;
}) {
  const fill = tone === 'exhausted' ? 'bg-destructive' : tone === 'alert' ? 'bg-warning' : 'bg-primary';
  const now = Math.max(0, Math.min(100, value));
  return (
    <div
      aria-label={label}
      aria-valuemax={max ?? 100}
      aria-valuemin={0}
      aria-valuenow={Math.round(now)}
      className="relative h-2 w-full rounded-[4px] bg-secondary"
      data-testid={testId}
      role="meter"
    >
      <div className={`h-full rounded-[4px] ${fill}`} style={{ width: `${now}%` }} />
      {mark !== null && mark !== undefined && mark > 0 && mark < 100 ? (
        <span
          aria-hidden
          className="absolute -top-0.5 h-3 w-px bg-foreground/60"
          data-testid="meter-mark"
          style={{ left: `${mark}%` }}
        />
      ) : null}
    </div>
  );
}
