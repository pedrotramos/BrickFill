import { useCallback, useEffect, useMemo, useState } from 'react';
import { errorText } from '../../lib/api-errors';
import type { TemplatesState, CategoryTemplate } from '../../lib/editors';
import { loadExplain, loadTemplatesOnce } from '../../lib/rules-api';
import { eventsForRules } from '../../lib/history';
import type { Explain, ScopeRow, TemplateRecord } from '../../lib/rules';
import { loadSettings, type SettingsEvent, type SettingsState } from '../../lib/settings';

export interface RulesData {
  explain: Explain;
  settings: SettingsState;
  templates: TemplatesState;
  scopeRow: ScopeRow | null;
  scopeVersion: { updatedBy: string; updatedAt: string | null; version: number } | null;
  template: TemplateRecord | null;
  templateFull: CategoryTemplate | null;
  canEdit: boolean;
  history: SettingsEvent[];
}

/**
 * The three reads one category's screen is made of: `explain` (values and origins), the settings (the category's own
 * override, the manifest, who may edit) and the templates (the matched one, to write template rules back to it).
 */
export function useRulesData(categoryId: string) {
  const [data, setData] = useState<RulesData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const [explain, settings, templates] = await Promise.all([
          loadExplain(categoryId, signal),
          loadSettings(signal),
          loadTemplatesOnce(),
        ]);
        if (signal?.aborted) return;
        setData(assemble(explain, settings, templates));
      } catch (caught) {
        if (!signal?.aborted) setError(errorText(caught, 'errors:RULES_LOAD_FAILED'));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [categoryId]
  );

  useEffect(() => {
    const controller = new AbortController();
    setData(null);
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);

  return useMemo(() => ({ data, loading, error, reload: () => reload() }), [data, loading, error, reload]);
}

export function assemble(explain: Explain, settings: SettingsState, templates: TemplatesState): RulesData {
  const row = settings.categories.find(
    (item) => item.scope === explain.target.scope && item.scopeId === explain.target.id
  );
  const templateFull = explain.template
    ? (templates.templates.find((item) => item.id === explain.template?.id) ?? null)
    : null;
  return {
    explain,
    settings,
    templates,
    scopeRow: row
      ? {
          overrides: row.overrides,
          version: row.version,
          contentLanguage: row.contentLanguage,
          contentProfile: row.contentProfile,
          scopeName: row.scopeName,
        }
      : null,
    scopeVersion: row ? { updatedBy: row.updatedBy, updatedAt: row.updatedAt, version: row.version } : null,
    template: templateFull
      ? { id: templateFull.id, revision: templateFull.revision, overrides: templateFull.overrides }
      : null,
    templateFull,
    canEdit: settings.canEdit && templates.canEdit,
    history: eventsForRules([...settings.history, ...templates.history], {
      templateId: explain.template?.id ?? null,
      scopes: [{ scope: explain.target.scope, id: explain.target.id }],
    }).sort((a, b) => b.id - a.id),
  };
}

/** Match rules of the active templates, so the category switcher also finds a category by its synonyms. */
export function useTemplateSynonyms() {
  const [matches, setMatches] = useState<TemplatesState['templates'][number]['match'][]>([]);
  useEffect(() => {
    let live = true;
    loadTemplatesOnce()
      .then((state) => {
        if (live) setMatches(state.templates.filter((item) => item.active).map((item) => item.match));
      })
      .catch(() => undefined); // without synonyms the switcher still searches names and ids
    return () => {
      live = false;
    };
  }, []);
  return matches;
}
