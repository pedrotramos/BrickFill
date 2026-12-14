import { Badge } from '@databricks/appkit-ui/react';
import { Asterisk, BadgeCheck, Camera, FileCheck2, ShieldAlert, TriangleAlert } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { hostname } from '../../lib/evidence';
import { ToneBadge } from '../StatusBadge';
import type { AttributeView } from './types';

const SOURCE_TIERS = new Set(['official', 'authorized_distributor', 'recognized_retailer', 'other']);

/** The backing of a value as one tag: on the page, to check, by text, none. */
export function EvidenceTag({
  attribute,
}: {
  attribute: Pick<AttributeView, 'evidence' | 'references' | 'reference'>;
}) {
  const { t } = useTranslation();
  switch (attribute.evidence) {
    case 'captured': {
      const host = attribute.reference ? hostname(attribute.reference.url) : null;
      return (
        <span title={host ? t('product:evidenceState.capturedFrom', { host }) : undefined}>
          <ToneBadge icon={Camera} tone="success">
            {t('product:evidenceState.captured')}
          </ToneBadge>
        </span>
      );
    }
    case 'check':
      return (
        <ToneBadge icon={TriangleAlert} tone="warning">
          {t('product:evidenceState.check')}
        </ToneBadge>
      );
    case 'text':
      return (
        <ToneBadge icon={FileCheck2} tone="neutral">
          {t('product:audit.references', { count: attribute.references.length })}
        </ToneBadge>
      );
    case 'missing':
      return (
        <ToneBadge icon={ShieldAlert} tone="danger">
          {t('product:audit.noReference')}
        </ToneBadge>
      );
    default:
      return <span className="text-sm text-muted-foreground">—</span>;
  }
}

/** The tags beside an attribute's name: required, not applicable, why a candidate was not published. */
export function AttributeTags({ attribute }: { attribute: AttributeView }) {
  const { t } = useTranslation();
  return (
    <>
      {attribute.required ? (
        <ToneBadge icon={Asterisk} tone="quiet">
          {t('product:attributes.required')}
        </ToneBadge>
      ) : null}
      {!attribute.applicable ? <Badge variant="outline">{t('product:attributes.notApplicable')}</Badge> : null}
      {attribute.candidateLabel ? (
        <ToneBadge
          icon={attribute.candidateOnly ? TriangleAlert : undefined}
          tone={attribute.candidateOnly ? 'warning' : 'quiet'}
        >
          {attribute.candidateLabel}
        </ToneBadge>
      ) : null}
    </>
  );
}

export function TierBadge({ tier }: { tier?: string | null }) {
  const { t } = useTranslation();
  if (!tier) return null;
  return (
    <ToneBadge icon={tier === 'official' ? BadgeCheck : undefined} tone={tier === 'official' ? 'success' : 'neutral'}>
      {SOURCE_TIERS.has(tier) ? t(`product:audit.sourceTier.${tier}`) : tier}
    </ToneBadge>
  );
}
