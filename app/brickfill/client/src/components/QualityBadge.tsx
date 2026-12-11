import type { ReactNode } from 'react';
import { Badge } from '@databricks/appkit-ui/react';
import { CircleCheck, CircleX, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useTranslation } from '../i18n/react';

export type QualityVerdict = 'good' | 'check' | 'poor';

const ICONS: Record<QualityVerdict, LucideIcon> = { good: CircleCheck, check: TriangleAlert, poor: CircleX };

function isQualityVerdict(value: unknown): value is QualityVerdict {
  return value === 'good' || value === 'check' || value === 'poor';
}

/**
 * A quality verdict (image checks, composite scores) in the `--quality-*` pairs, always icon + word. `children`
 * replaces the default word with a more specific one ("Low resolution").
 */
export function QualityBadge({ verdict, children }: { verdict: string; children?: ReactNode }) {
  const { t } = useTranslation();
  if (!isQualityVerdict(verdict)) return null;
  const Icon = ICONS[verdict];
  return (
    <Badge
      className="whitespace-nowrap border-transparent"
      data-quality={verdict}
      data-testid="quality-badge"
      style={{ color: `var(--quality-${verdict}-fg)`, backgroundColor: `var(--quality-${verdict}-bg)` }}
      variant="outline"
    >
      <Icon aria-hidden />
      {children ?? t(`workflow:quality.${verdict}`)}
    </Badge>
  );
}
