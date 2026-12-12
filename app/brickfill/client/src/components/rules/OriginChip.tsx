import { Link } from 'react-router';
import { Info } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { formatRuleValue, originLink, type ExplainRule } from '../../lib/rules';

/**
 * "From: Template “Headphones” rev 4": the record that gave this rule its value, exactly as the server's `explain`
 * says (the UI never works precedence out). A record people edit opens on click; a lower layer the winner replaced is
 * listed under it.
 */
export function OriginChip({ rule }: { rule: Pick<ExplainRule, 'key' | 'origin' | 'shadowed'> }) {
  const { t, i18n } = useTranslation();
  const { origin } = rule;
  const layerKey = `rules:origin.layers.${origin.layer}`;
  const layer = i18n.exists(layerKey) ? t(layerKey) : origin.layer;
  // the global record and the profile carry their own name in the layer word
  const named = origin.layer !== 'GLOBAL' && origin.label;
  const text = named ? t('rules:origin.from', { layer, label: origin.label }) : t('rules:origin.fromBare', { layer });
  const revision = origin.revision !== null ? t('rules:origin.revision', { revision: origin.revision }) : null;
  const link = originLink(origin);
  const body = (
    <>
      <Info aria-hidden className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 break-words">
        {text}
        {revision ? <span className="text-muted-foreground"> · {revision}</span> : null}
      </span>
    </>
  );
  const shared = 'inline-flex max-w-full items-start gap-1.5 rounded-md text-xs leading-5';
  return (
    <div className="space-y-0.5" data-testid={`rule-origin-${rule.key}`} data-layer={origin.layer}>
      {link ? (
        // no aria-label: the name is what the link shows, then a hidden hint (WCAG 2.5.3, label in name)
        <Link
          className={`${shared} touch-min -mx-1 px-1 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
          to={link}
        >
          {body}
          <span className="sr-only">. {t('rules:origin.open')}</span>
        </Link>
      ) : (
        <span className={`${shared} text-muted-foreground`}>{body}</span>
      )}
      {rule.shadowed.slice(0, 2).map((item) => {
        const key = `rules:origin.layers.${item.layer}`;
        return (
          <p className="pl-5 text-xs leading-5 text-muted-foreground" key={`${item.layer}:${item.recordId}`}>
            {t('rules:origin.shadow', {
              layer: i18n.exists(key) ? t(key) : item.layer,
              value: formatRuleValue(item.value),
            })}
          </p>
        );
      })}
    </div>
  );
}
