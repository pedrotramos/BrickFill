import { Link } from 'react-router';
import { Card, CardContent, CardHeader, CardTitle } from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';
import { WorkflowBadge } from '../WorkflowBadge';
import { flowSegments, type CatalogOverview } from '../../lib/catalog-query';
import { catalogHref, viewForState } from '../../lib/catalog-url';
import { formatNumber } from '../../lib/formatters';
import { WORKFLOW_PRESENTATION, isWorkflowState, type WorkflowState } from '../../lib/workflow';

/** The fill of a state's segment: the state's own token, so the bar and the tags are the same color (ui-spec §6.1). */
function segmentStyle(state: WorkflowState): React.CSSProperties {
  const { token } = WORKFLOW_PRESENTATION[state];
  switch (state) {
    case 'NOT_ENRICHED':
      return { backgroundColor: 'color-mix(in oklab, var(--muted-foreground) 38%, transparent)' };
    case 'IN_REVIEW':
      return { backgroundColor: 'color-mix(in oklab, var(--secondary-foreground) 70%, transparent)' };
    case 'PUBLISHED':
      return { backgroundColor: `var(--state-${token}-bg)` };
    case 'REOPENED':
      // dashed state: stripes, so it never reads as the solid "awaiting" amber beside it
      return {
        backgroundColor: 'var(--state-reopened-bg)',
        backgroundImage: 'repeating-linear-gradient(135deg, var(--state-reopened-fg) 0 2px, transparent 2px 6px)',
        boxShadow: 'inset 0 0 0 1px var(--state-reopened-fg)',
      };
    default:
      return { backgroundColor: `var(--state-${token}-fg)` };
  }
}

/**
 * Where the products are, as one stacked bar (ui-spec §4.2): segments sized by count (8px at least), a legend row per
 * state with icon + label + count. The bar is a picture with a text alternative; the legend rows are the controls and
 * each links to the catalog filtered to that state.
 */
export function FlowBar({ overview }: { overview: CatalogOverview }) {
  const { t } = useTranslation();
  const segments = flowSegments(overview.states);
  const summary = segments
    .map((segment) =>
      t('overview:flow.segment', {
        label: t(WORKFLOW_PRESENTATION[segment.state].labelKey),
        count: segment.count,
      })
    )
    .join(', ');
  return (
    <Card className="gap-4 py-5" data-testid="overview-flow">
      <CardHeader className="px-5">
        <CardTitle className="text-sm font-semibold">{t('overview:flow.heading', { count: overview.total })}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 px-5">
        {segments.length ? (
          <>
            <div
              aria-label={t('overview:flow.bar', { summary })}
              className="flex h-3 gap-0.5 overflow-hidden rounded-full"
              data-testid="overview-flow-bar"
              role="img"
            >
              {segments.map((segment) => (
                <span
                  aria-hidden="true"
                  className="block min-w-2 first:rounded-l-full last:rounded-r-full"
                  data-state={segment.state}
                  key={segment.state}
                  style={{ flexGrow: segment.share * 1000, flexBasis: 0, ...segmentStyle(segment.state) }}
                />
              ))}
            </div>
            <ul aria-label={t('overview:flow.legend')} className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
              {segments.map((segment) => {
                const target = isWorkflowState(segment.state) ? viewForState(segment.state) : null;
                const row = (
                  <>
                    <WorkflowBadge state={segment.state} />
                    <span className="ml-auto text-sm font-medium tabular-nums">{formatNumber(segment.count)}</span>
                  </>
                );
                return (
                  <li key={segment.state}>
                    {target ? (
                      <Link
                        className="touch-min -mx-2 flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-testid={`overview-flow-${segment.state.toLowerCase().replace(/_/g, '-')}`}
                        to={catalogHref(target)}
                      >
                        {row}
                      </Link>
                    ) : (
                      <div className="flex items-center gap-2 py-1.5">{row}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{t('overview:flow.empty')}</p>
        )}
      </CardContent>
    </Card>
  );
}
