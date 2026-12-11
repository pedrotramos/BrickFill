import type { CSSProperties } from 'react';
import { Badge } from '@databricks/appkit-ui/react';
import {
  CircleCheck,
  CircleCheckBig,
  CircleDashed,
  CircleHelp,
  CircleX,
  Clock,
  Eye,
  LoaderCircle,
  RotateCcw,
  type LucideIcon,
} from 'lucide-react';
import { useTranslation } from '../i18n/react';
import { presentationFor, type WorkflowIcon } from '../lib/workflow';

const ICONS: Record<WorkflowIcon, LucideIcon> = {
  CircleDashed,
  LoaderCircle,
  Clock,
  Eye,
  CircleCheck,
  CircleCheckBig,
  RotateCcw,
  CircleX,
};

/**
 * The only drawing of a product's workflow state (ui-spec §3.2): icon + label + the `--state-*` tokens of the state.
 * The state comes from the server; an unknown code is shown as is, neutral, never mapped to another state.
 */
export function WorkflowBadge({ state, className = '' }: { state: string | null | undefined; className?: string }) {
  const { t } = useTranslation();
  const presentation = presentationFor(state);
  if (!presentation) {
    return (
      <Badge
        className={`whitespace-nowrap text-muted-foreground ${className}`.trim()}
        data-testid="workflow-badge"
        data-workflow-state="UNKNOWN"
        variant="outline"
      >
        <CircleHelp aria-hidden />
        {state?.trim() ? state : t('workflow:state.unknown')}
      </Badge>
    );
  }
  const Icon = ICONS[presentation.icon];
  const style: CSSProperties = {
    color: `var(--state-${presentation.token}-fg)`,
    backgroundColor: `var(--state-${presentation.token}-bg)`,
    borderColor: `var(--state-${presentation.token}-border)`,
    borderStyle: presentation.border,
  };
  return (
    <Badge
      className={`whitespace-nowrap ${className}`.trim()}
      data-testid="workflow-badge"
      data-workflow-state={state}
      style={style}
      variant="outline"
    >
      <Icon aria-hidden className={presentation.spins ? 'motion-safe:animate-spin' : undefined} />
      {t(presentation.labelKey)}
    </Badge>
  );
}
