import { Link } from 'react-router';
import { useTranslation } from '../../i18n/react';
import { RULE_SECTIONS, type RuleSection } from '../../lib/rules';

/** The five sections (Hick: five, no more). Each is a link, so the URL says which one is open and Back works. */
export function SectionTabs({
  active,
  basePath,
  changed,
}: {
  active: RuleSection;
  basePath: string;
  changed: ReadonlySet<RuleSection>;
}) {
  const { t } = useTranslation();
  return (
    <nav
      aria-label={t('rules:nav')}
      className="-mx-4 overflow-x-auto px-4 md:mx-0 md:px-0"
      data-testid="rules-sections"
    >
      <ul className="flex min-w-max gap-1 border-b">
        {RULE_SECTIONS.map((section) => (
          <li key={section}>
            <Link
              aria-current={section === active ? 'page' : undefined}
              className={`touch-min -mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                section === active
                  ? 'border-primary font-semibold text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
              data-testid={`rules-tab-${section}`}
              to={`${basePath}?section=${section}`}
            >
              {t(`rules:sections.${section}.label`)}
              {changed.has(section) ? (
                <span aria-label={t('rules:rule.changed')} className="h-1.5 w-1.5 rounded-full bg-warning" role="img" />
              ) : null}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
