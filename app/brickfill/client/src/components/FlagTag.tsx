import type { CSSProperties } from 'react';
import { Link } from 'react-router';
import { Badge } from '@databricks/appkit-ui/react';
import { History, Images, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useTranslation } from '../i18n/react';
import { FLAG_PRESENTATION, activeFlags, type FlagKey, type Workflow, type WorkflowTone } from '../lib/workflow';

const ICONS: Record<(typeof FLAG_PRESENTATION)[FlagKey]['icon'], LucideIcon> = { History, Images, TriangleAlert };

/** Outline tags: the tone's text and border, no fill, so a flag never competes with the state tag. */
const TONE_COLOR: Record<WorkflowTone, string> = {
  neutral: 'var(--muted-foreground)',
  quiet: 'var(--secondary-foreground)',
  info: 'var(--info)',
  success: 'var(--success)',
  warning: 'var(--warning)',
  danger: 'var(--destructive)',
};

/**
 * One flag next to the state (ui-spec §3.2). The exception flag links to Runs; the server's failure code is in the
 * tag's text. (A deep link needs the request id, which the `workflow` object does not carry yet.)
 */
export function FlagTag({ flag, workflow }: { flag: FlagKey; workflow?: Pick<Workflow, 'flags'> }) {
  const { t } = useTranslation();
  const presentation = FLAG_PRESENTATION[flag];
  const Icon = ICONS[presentation.icon];
  const color = TONE_COLOR[presentation.tone];
  const style: CSSProperties = { color, borderColor: flag === 'previouslyEnriched' ? 'var(--border)' : color };
  const exception = flag === 'exception' ? workflow?.flags.exception : null;
  const hint = exception ? t('workflow:flagHint.exception', { code: exception.code }) : undefined;
  const tag = (
    <Badge
      className="whitespace-nowrap bg-transparent"
      data-testid={`flag-${flag}`}
      style={style}
      title={hint}
      variant="outline"
    >
      <Icon aria-hidden />
      {t(presentation.labelKey)}
      {hint ? <span className="sr-only">: {hint}</span> : null}
    </Badge>
  );
  if (exception) {
    return (
      <Link className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" to="/runs">
        {tag}
      </Link>
    );
  }
  return tag;
}

/** Every flag that is true for this product, in the fixed order. */
export function WorkflowFlags({ workflow }: { workflow: Pick<Workflow, 'flags'> }) {
  const flags = activeFlags(workflow);
  if (!flags.length) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {flags.map((flag) => (
        <FlagTag flag={flag} key={flag} workflow={workflow} />
      ))}
    </span>
  );
}
