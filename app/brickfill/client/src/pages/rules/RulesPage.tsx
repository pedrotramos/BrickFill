import type { ComponentType } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useTranslation } from '../../i18n/react';
import { RULES_SECTIONS, type RulesSection } from '../../components/AppShell/navigation';
import { AttributesPage } from '../AttributesPage';
import { InstructionsPage } from '../InstructionsPage';
import { SettingsPage } from '../SettingsPage';
import { TemplatesPage } from '../TemplatesPage';

const SECTION_PAGES: Record<RulesSection, ComponentType> = {
  settings: SettingsPage,
  templates: TemplatesPage,
  attributes: AttributesPage,
  instructions: InstructionsPage,
};

const LABELS: Record<RulesSection, string> = {
  settings: 'common:nav.settings',
  templates: 'common:nav.templates',
  attributes: 'common:nav.attributes',
  instructions: 'common:nav.instructions',
};

/**
 * Stub created by FE-1; FE-7 owns this file (ui-spec §4.9). Until the merged Rules screen lands, `?section=` shows the
 * 0.4 Configure screen it replaces, unchanged, so every old link and every setting stays reachable.
 */
export function RulesPage() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const requested = params.get('section');
  const section: RulesSection = RULES_SECTIONS.find((value) => value === requested) ?? 'settings';
  const Page = SECTION_PAGES[section];
  return (
    <div className="space-y-6" data-testid="page-rules">
      <nav aria-label={t('common:nav.rulesSections')} className="mx-auto flex w-full max-w-7xl flex-wrap gap-2">
        {RULES_SECTIONS.map((value) => (
          <Link
            aria-current={value === section ? 'page' : undefined}
            className={`touch-min rounded-md border px-3 py-1 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              value === section
                ? 'border-primary font-semibold text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
            key={value}
            to={`/rules?section=${value}`}
          >
            {t(LABELS[value])}
          </Link>
        ))}
      </nav>
      <Page />
    </div>
  );
}
