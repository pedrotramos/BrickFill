import { useMemo } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { Label } from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';
import { CategoryCombobox } from '../../components/CategoryCombobox';
import { PageHeader } from '../../components/PageHeader';
import { CategoryRules } from '../../components/rules/CategoryRules';
import { SectionTabs } from '../../components/rules/SectionTabs';
import { useTemplateSynonyms } from '../../components/rules/use-rules';
import { useCatalogQuery } from '../../lib/catalog-query';
import {
  categoryOptions,
  type CategoryLevel,
  type CategoryOption,
  type CategoryTreeRow,
} from '../../lib/category-tree';
import { sectionFromParam } from '../../lib/rules';
import { AttributesPage } from './AttributesPage';
import { InstructionsPage } from './InstructionsPage';
import { SettingsPage } from './SettingsPage';
import { TemplatesPage } from './TemplatesPage';

const NO_PARAMETERS = {};
const NO_CHANGES: ReadonlySet<never> = new Set();
const LEVELS: CategoryLevel[] = ['department', 'category', 'subcategory'];

/** Names from the department down to the level an id names (the first tree row that carries it). */
function trailOf(rows: readonly CategoryTreeRow[], id: string): string[] {
  const row = rows.find((item) => item.subcategory_id === id || item.category_id === id || item.department_id === id);
  if (!row) return [];
  const names =
    row.subcategory_id === id
      ? [row.department, row.category, row.subcategory]
      : row.category_id === id
        ? [row.department, row.category]
        : [row.department];
  return names.filter((name): name is string => Boolean(name));
}

/**
 * Rules (ui-spec §4.9): what the agent writes and how it is checked, one category at a time, with where each value comes
 * from. `/rules/:categoryId` is that screen; `/rules` is the workspace level (global settings, category templates,
 * instructions), which is also where every 0.4.x Configure link lands (`?section=settings|templates|…`).
 */
export function RulesPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { categoryId } = useParams();
  const [params] = useSearchParams();
  const section = sectionFromParam(params.get('section'));
  const tree = useCatalogQuery('category_tree', NO_PARAMETERS);
  const matches = useTemplateSynonyms();

  const options = useMemo<CategoryOption[]>(() => {
    const rows = (tree.data ?? []) as CategoryTreeRow[];
    return LEVELS.flatMap((level) =>
      categoryOptions(rows, level, matches).map((option) => ({
        ...option,
        path: [t(`rules:category.level.${level}`), option.path].filter(Boolean).join(' · '),
      }))
    );
  }, [matches, t, tree.data]);

  // Department › Category › Subcategory of the category being viewed, from the catalog tree
  const trail = categoryId ? trailOf((tree.data ?? []) as CategoryTreeRow[], categoryId) : [];

  const go = (id: string | null) =>
    void navigate(`${id ? `/rules/${encodeURIComponent(id)}` : '/rules'}?section=${section}`);
  const basePath = categoryId ? `/rules/${encodeURIComponent(categoryId)}` : '/rules';

  return (
    <div className="mx-auto w-full max-w-7xl space-y-5" data-testid="page-rules">
      <PageHeader description={t('rules:subtitle')} title={t('rules:title')} />
      <div className="max-w-xl space-y-1.5">
        <Label htmlFor="rules-category">{t('rules:category.label')}</Label>
        <CategoryCombobox
          allLabel={t('rules:category.workspace')}
          disabled={tree.loading}
          id="rules-category"
          options={options}
          placeholder={t('rules:category.placeholder')}
          value={categoryId ?? null}
          onChange={(value) => go(value)}
        />
        {!categoryId ? <p className="text-xs text-muted-foreground">{t('rules:category.pick')}</p> : null}
      </div>
      {categoryId ? (
        <CategoryRules basePath={basePath} categoryId={categoryId} key={categoryId} trail={trail} />
      ) : (
        <div className="space-y-5" data-testid="rules-workspace">
          <SectionTabs active={section} basePath={basePath} changed={NO_CHANGES} />
          {section === 'source' ? <SettingsPage embedded /> : null}
          {section === 'title' ? <TemplatesPage embedded /> : null}
          {section === 'attributes' ? <AttributesPage embedded /> : null}
          {section === 'instructions' ? <InstructionsPage embedded /> : null}
          {section === 'images' ? (
            <p
              className="rounded-lg border bg-card px-5 py-4 text-sm text-muted-foreground"
              data-testid="rules-images-workspace"
            >
              {t('rules:images.workspace')}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
