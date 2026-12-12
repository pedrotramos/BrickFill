import { Link } from 'react-router';
import { Badge, Button } from '@databricks/appkit-ui/react';
import { Undo2 } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import type { ExplainRule } from '../../lib/rules';
import type { OverrideSpec } from '../../lib/settings';
import { OriginChip } from './OriginChip';
import { RuleControl } from './RuleControl';

/**
 * One rule: its name, the control, and where its value comes from. A changed rule is marked by an accent edge and a
 * text badge (never color alone); "Use the inherited value" shows only when this very record holds the value.
 */
export function RuleRow({
  rule,
  spec,
  label,
  help,
  draft,
  hasDraft,
  holdsHere,
  editable,
  heldByTemplate,
  blockedReason,
  templateId,
  templateName,
  onChange,
}: {
  rule: ExplainRule;
  spec: OverrideSpec | undefined;
  label: string;
  help: string | null;
  draft: unknown;
  hasDraft: boolean;
  /** This record (the category's override, or the matched template) holds the current value. */
  holdsHere: boolean;
  editable: boolean;
  /** The template holds this value, so a save writes to that template and every category it covers. */
  heldByTemplate: boolean;
  blockedReason: 'templateGone' | null;
  templateId: string | null;
  templateName: string | null;
  onChange: (next: unknown) => void;
}) {
  const { t } = useTranslation();
  const resetting = hasDraft && draft === null;
  const shown = hasDraft && !resetting ? draft : rule.value;
  const isSections = spec?.type === 'sections';
  const readOnly = !editable || blockedReason !== null || isSections;
  // lists and structures need the width; a number, a switch or a choice sits beside its name (settings-screen pattern)
  const wide = spec?.type === 'string_list' || spec?.type === 'sections' || !spec;
  const control = (
    <RuleControl disabled={readOnly} label={label} ruleKey={rule.key} spec={spec} value={shown} onChange={onChange} />
  );
  return (
    <div
      className={`grid gap-3 border-l-2 px-4 py-4 sm:px-5 ${hasDraft ? 'border-l-primary bg-primary/[0.04]' : 'border-l-transparent'}`}
      data-rule={rule.key}
      data-testid={`rule-${rule.key}`}
    >
      <div className={wide ? 'grid gap-3' : 'grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start sm:gap-6'}>
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="text-sm font-medium" id={`rule-label-${rule.key}`}>
              {label}
            </h3>
            {hasDraft ? (
              <Badge variant="outline">{resetting ? t('rules:rule.resetDone') : t('rules:rule.changed')}</Badge>
            ) : null}
          </div>
          {help ? <p className="text-xs text-muted-foreground">{help}</p> : null}
          <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
            <OriginChip rule={rule} />
            {editable && !readOnly && holdsHere && !resetting ? (
              <Button
                className="touch-min -my-1 h-7 px-2 text-xs"
                data-testid={`rule-reset-${rule.key}`}
                size="sm"
                type="button"
                variant="ghost"
                onClick={() => onChange(null)}
              >
                <Undo2 aria-hidden className="mr-1 h-3.5 w-3.5" />
                {t('rules:rule.reset')}
              </Button>
            ) : null}
            {resetting ? (
              <Button
                className="touch-min -my-1 h-7 px-2 text-xs"
                size="sm"
                type="button"
                variant="ghost"
                onClick={() => onChange(undefined)}
              >
                {t('rules:saveBar.discard')}
              </Button>
            ) : null}
          </div>
        </div>
        {wide ? control : <div className="sm:justify-self-end">{control}</div>}
      </div>
      {heldByTemplate && !isSections && editable ? (
        <p className="text-xs text-muted-foreground" data-testid={`rule-shared-${rule.key}`}>
          {t('rules:rule.sharedTemplate', { name: templateName ?? templateId ?? '' })}
        </p>
      ) : null}
      {isSections ? (
        <p className="text-xs text-muted-foreground">
          {templateId ? (
            <Link
              className="font-medium text-foreground underline underline-offset-2"
              to={`/rules/templates/${encodeURIComponent(templateId)}`}
            >
              {t('rules:rule.editTemplate')}
            </Link>
          ) : (
            <>
              {t('rules:rule.noTemplate')}{' '}
              <Link className="font-medium text-foreground underline underline-offset-2" to="/rules/templates/new">
                {t('rules:rule.createTemplate')}
              </Link>
            </>
          )}
        </p>
      ) : null}
      {blockedReason === 'templateGone' ? (
        <p className="text-xs text-muted-foreground" data-testid={`rule-blocked-${rule.key}`}>
          {t('rules:rule.templateGone')}
        </p>
      ) : null}
    </div>
  );
}
