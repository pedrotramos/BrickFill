import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { AlertCircle, ChevronRight, Lock } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { ChangeLog } from '../ChangeLog';
import { ConflictDialog } from '../ConflictDialog';
import { formatDate } from '../../lib/formatters';
import { groupEvents } from '../../lib/history';
import { parseConflict, type ConflictInfo } from '../../lib/api/client';
import { errorText } from '../../lib/api-errors';
import {
  planSave,
  runSave,
  rulesBySection,
  sectionFromParam,
  sectionOfKey,
  setDraftValue,
  type RuleDraft,
  type RuleSection,
} from '../../lib/rules';
import {
  conflictKind,
  keyConflictOf,
  putScopeOverrides,
  putTemplateOverrides,
  RulesApiError,
} from '../../lib/rules-api';
import { InstructionsPage } from '../../pages/rules/InstructionsPage';
import { AttributesPage } from '../../pages/rules/AttributesPage';
import { LeaveGuard } from './LeaveGuard';
import { LivePreview, type PreviewChange } from './LivePreview';
import { RuleRow } from './RuleRow';
import { SaveBar } from './SaveBar';
import { SectionTabs } from './SectionTabs';
import { useRulesData, type RulesData } from './use-rules';

/** Labels and help of a rule key: the Rules namespace first, the key as written for one it does not know yet. */
function useRuleText() {
  const { t, i18n } = useTranslation();
  return {
    // Rules namespace first, then the settings labels (where the image rules' labels arrive), then the key as written
    label: (key: string) =>
      i18n.exists(`rules:keys.${key}.label`)
        ? t(`rules:keys.${key}.label`)
        : i18n.exists(`settings:overrides.${key}.label`)
          ? t(`settings:overrides.${key}.label`)
          : key,
    help: (key: string) =>
      i18n.exists(`rules:keys.${key}.help`)
        ? t(`rules:keys.${key}.help`)
        : i18n.exists(`settings:overrides.${key}.help`)
          ? t(`settings:overrides.${key}.help`)
          : null,
  };
}

function EmptyCard({ title, body }: { title: string; body: string }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle aria-level={2} className="text-base" role="heading">
          {title}
        </CardTitle>
        <CardDescription className="max-w-prose">{body}</CardDescription>
      </CardHeader>
    </Card>
  );
}

/** One category's rules: five sections, the origin of every value, a draft, a live preview and one save. */
export function CategoryRules({
  categoryId,
  basePath,
  trail,
}: {
  categoryId: string;
  basePath: string;
  trail: string[];
}) {
  const { t } = useTranslation();
  const text = useRuleText();
  const [params] = useSearchParams();
  const section = sectionFromParam(params.get('section'));
  const { data, loading, error, reload } = useRulesData(categoryId);
  const [draft, setDraft] = useState<RuleDraft>({});
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [keyConflict, setKeyConflict] = useState<string | null>(null);
  const [pending, setPending] = useState<{
    record: 'template' | 'scope';
    saved: ('template' | 'scope')[];
    keys: string[];
  } | null>(null);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);

  const plan = useMemo(
    () =>
      data
        ? planSave({ explain: data.explain, draft, scopeRow: data.scopeRow, template: data.template })
        : { scope: null, template: null, blocked: [] as string[] },
    [data, draft]
  );
  const dirtyKeys = Object.keys(draft);
  const dirty = dirtyKeys.length > 0;
  const changedSections = new Set<RuleSection>(dirtyKeys.map(sectionOfKey));

  const writes = data
    ? [
        ...(plan.template
          ? [
              t('rules:saveBar.template', {
                name: data.templateFull?.name ?? plan.template.id,
                from: plan.template.expectedRevision,
                to: plan.template.expectedRevision + 1,
              }),
            ]
          : []),
        ...(plan.scope ? [t('rules:saveBar.scope', { name: data.explain.target.name })] : []),
      ]
    : [];

  const change = (key: string, value: unknown) => {
    if (!data) return;
    const rule = data.explain.effective.find((item) => item.key === key);
    if (!rule) return;
    setSaveError(null);
    if (value === undefined) {
      setDraft((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    } else {
      setDraft((current) => setDraftValue(current, rule, value));
    }
  };

  const save = async () => {
    if (!data || (!plan.scope && !plan.template)) return;
    setSaving(true);
    setSaveError(null);
    setPending(null);
    setKeyConflict(null);
    const note = reason.trim() || undefined;
    const result = await runSave(plan, {
      template: (item) => {
        const full = data.templateFull;
        if (!full) throw new Error('template unavailable');
        return putTemplateOverrides(item.id, {
          name: full.name,
          match: full.match,
          active: full.active,
          overrides: item.overrides,
          expectedRevision: item.expectedRevision,
          reason: note,
        });
      },
      scope: (item) => putScopeOverrides(item.scope, item.scopeId, { ...item.body, reason: note }),
    });
    if (!result.failed) setReason('');
    // what was written is no longer a change; what failed stays in the draft, so nothing typed is lost
    const writtenKeys = new Set([
      ...(result.saved.includes('template') ? (plan.template?.keys ?? []) : []),
      ...(result.saved.includes('scope') ? (plan.scope?.keys ?? []) : []),
    ]);
    setDraft((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !writtenKeys.has(key))));
    if (result.failed) {
      const { error, record, keys } = result.failed;
      const kind = conflictKind(error);
      const collision = keyConflictOf(error);
      if (collision) {
        setKeyConflict(
          t('rules:conflict.keysDescription', {
            keys: collision.keys.map((key) => text.label(key)).join(', '),
            template: data.templateFull?.name ?? collision.templateId,
            revision: collision.templateRevision,
          })
        );
      } else if (kind === 'version' && error instanceof RulesApiError) {
        const body = error.body && typeof error.body === 'object' ? (error.body as { conflict?: unknown }) : {};
        setConflict(parseConflict(body.conflict));
      } else {
        setSaveError(errorText(error, 'errors:SETTINGS_SAVE_FAILED'));
      }
      setPending({
        record,
        saved: result.saved,
        keys: keys.map((key) => text.label(key)),
      });
    }
    setSaving(false);
    await reload();
  };

  if (!data) {
    return (
      <div className="space-y-4" data-testid="rules-loading">
        {error ? (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>{t('rules:loadError')}</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center gap-3">
              {error}
              <Button size="sm" variant="outline" onClick={() => void reload()}>
                {t('common:actions.retry')}
              </Button>
            </AlertDescription>
          </Alert>
        ) : loading ? (
          <>
            <Skeleton className="h-10" />
            <Skeleton className="h-72" />
          </>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-5" data-testid="rules-category">
      <LeaveGuard when={dirty && !saving} />
      <ConflictDialog
        conflict={conflict}
        onDismiss={() => setConflict(null)}
        onKeepMine={() => setConflict(null)}
        onTakeTheirs={() => {
          setConflict(null);
          setDraft({});
        }}
      />
      <Header data={data} trail={trail} />
      {!data.canEdit ? (
        <Alert data-testid="rules-readonly">
          <Lock className="h-4 w-4" />
          <AlertTitle>{t('rules:readOnly.title')}</AlertTitle>
          <AlertDescription>{t('rules:readOnly.description')}</AlertDescription>
        </Alert>
      ) : null}
      {keyConflict ? (
        <Alert data-testid="rules-key-conflict" variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{t('rules:conflict.keysTitle')}</AlertTitle>
          <AlertDescription>{keyConflict}</AlertDescription>
        </Alert>
      ) : null}
      {pending ? (
        <Alert data-testid="rules-pending" variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>
            {pending.saved.length ? t('rules:pending.partialTitle') : t('rules:pending.noneTitle')}
          </AlertTitle>
          <AlertDescription>
            {pending.saved.length
              ? t('rules:pending.partial', {
                  saved: t(`rules:pending.record.${pending.saved[0]}`),
                  pending: t(`rules:pending.record.${pending.record}`),
                  keys: pending.keys.join(', '),
                })
              : t('rules:pending.none', {
                  pending: t(`rules:pending.record.${pending.record}`),
                  keys: pending.keys.join(', '),
                })}
          </AlertDescription>
        </Alert>
      ) : null}
      {saveError ? (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{saveError}</AlertDescription>
        </Alert>
      ) : null}
      <SectionTabs active={section} basePath={basePath} changed={changedSections} />
      <SectionBody change={change} data={data} draft={draft} section={section} />
      {section === 'attributes' || section === 'instructions' ? null : <HistoryCard data={data} />}
      {dirty ? (
        <SaveBar
          blocked={plan.blocked.length > 0 || (!plan.scope && !plan.template)}
          count={dirtyKeys.length}
          reason={reason}
          saving={saving}
          writes={writes}
          onDiscard={() => {
            setDraft({});
            setReason('');
            setSaveError(null);
            setKeyConflict(null);
            setPending(null);
          }}
          onReason={setReason}
          onSave={() => void save()}
        />
      ) : null}
    </div>
  );
}

function Header({ data, trail }: { data: RulesData; trail: string[] }) {
  const { t } = useTranslation();
  const row = data.scopeVersion;
  return (
    <div className="space-y-1">
      {trail.length ? (
        <nav aria-label={t('rules:category.trail')}>
          <ol className="flex flex-wrap items-center gap-x-1.5 text-sm" data-testid="rules-trail">
            {trail.map((part, index) => (
              <li className="flex items-center gap-1.5" key={`${part}-${index}`}>
                {index > 0 ? (
                  <span aria-hidden className="text-muted-foreground">
                    ›
                  </span>
                ) : null}
                <span
                  aria-current={index === trail.length - 1 ? 'location' : undefined}
                  className={index === trail.length - 1 ? 'font-medium' : 'text-muted-foreground'}
                >
                  {part}
                </span>
              </li>
            ))}
          </ol>
        </nav>
      ) : null}
      <p className="text-sm text-muted-foreground" data-testid="rules-revision">
        {row
          ? t('rules:category.saved', { revision: row.version, date: formatDate(row.updatedAt), user: row.updatedBy })
          : t('rules:category.inherits')}
      </p>
    </div>
  );
}

function SectionBody({
  section,
  data,
  draft,
  change,
}: {
  section: RuleSection;
  data: RulesData;
  draft: RuleDraft;
  change: (key: string, value: unknown) => void;
}) {
  const { t } = useTranslation();
  const text = useRuleText();
  const { explain } = data;
  const rules = rulesBySection(explain);
  const manifest = data.settings.manifest.overrides;

  if (section === 'attributes') {
    return explain.target.scope === 'subcategory' ? (
      <AttributesPage embedded key={explain.target.id} subcategoryId={explain.target.id} />
    ) : (
      <EmptyCard
        body={t('rules:attributes.pickBody', { name: explain.target.name })}
        title={t('rules:attributes.pickTitle')}
      />
    );
  }
  if (section === 'instructions') {
    return (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground" data-testid="rules-instructions-origin">
          {t('rules:sections.instructions.description')}
          {explain.instructions.version !== null
            ? ` ${t('rules:instructions.version', { version: explain.instructions.version })}.`
            : ''}
        </p>
        <InstructionsPage embedded />
      </div>
    );
  }

  const list = rules[section];
  const order = Array.isArray(draft.title_order)
    ? (draft.title_order as string[])
    : ((explain.effective.find((rule) => rule.key === 'title_order')?.value as string[] | undefined) ?? []);
  const maxRule = explain.effective.find((rule) => rule.key === 'title_max_length');
  const max =
    typeof draft.title_max_length === 'number'
      ? draft.title_max_length
      : typeof maxRule?.value === 'number'
        ? maxRule.value
        : null;
  const changes: PreviewChange[] = Object.entries(draft).flatMap(([key, value]) => {
    const rule = explain.effective.find((item) => item.key === key);
    return rule ? [{ key, label: text.label(key), before: rule.value, after: value }] : [];
  });

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_21rem]">
      <Card className="gap-0 overflow-hidden py-0" data-testid={`rules-section-${section}`}>
        <CardHeader className="border-b py-4">
          <CardTitle aria-level={2} className="text-base" role="heading">
            {t(`rules:sections.${section}.label`)}
          </CardTitle>
          <CardDescription>{t(`rules:sections.${section}.description`)}</CardDescription>
        </CardHeader>
        {section === 'source' ? (
          <p className="border-b px-5 py-4 text-xs text-muted-foreground" data-testid="rules-source-pointer">
            {t('rules:source.pointer')}{' '}
            <Link className="font-medium text-foreground underline underline-offset-2" to="/rules?section=source">
              {t('rules:source.open')}
            </Link>
          </p>
        ) : null}
        {list.length ? (
          <div className="divide-y">
            {list.map((rule) => {
              const heldByTemplate =
                rule.group === 'template' &&
                rule.origin.layer === 'TEMPLATE' &&
                rule.origin.recordId === explain.template?.id;
              const holdsHere =
                heldByTemplate ||
                (rule.origin.layer === explain.target.scope.toUpperCase() &&
                  rule.origin.recordId === explain.target.id);
              return (
                <RuleRow
                  blockedReason={heldByTemplate && !data.template ? 'templateGone' : null}
                  heldByTemplate={heldByTemplate}
                  draft={draft[rule.key]}
                  editable={data.canEdit}
                  hasDraft={Object.hasOwn(draft, rule.key)}
                  help={text.help(rule.key)}
                  holdsHere={holdsHere}
                  key={rule.key}
                  label={text.label(rule.key)}
                  rule={rule}
                  spec={manifest[rule.key]}
                  templateId={explain.template?.id ?? null}
                  templateName={data.templateFull?.name ?? null}
                  onChange={(value) => change(rule.key, value)}
                />
              );
            })}
          </div>
        ) : (
          <CardContent className="space-y-1 py-6" data-testid={`rules-empty-${section}`}>
            <p className="text-sm font-medium">
              {section === 'images' ? t('rules:images.empty') : t('rules:empty.none')}
            </p>
            {section === 'images' ? (
              <p className="max-w-prose text-sm text-muted-foreground">{t('rules:images.emptyHint')}</p>
            ) : null}
          </CardContent>
        )}
      </Card>
      <div className="space-y-4 lg:sticky lg:top-4">
        <LivePreview changes={changes} max={max} order={order} showTitle={section === 'title'} />
      </div>
    </div>
  );
}

function HistoryCard({ data }: { data: RulesData }) {
  const { t, i18n } = useTranslation();
  const fieldLabel = (fieldKey: string) => {
    const key = fieldKey.startsWith('overrides.') ? fieldKey.slice('overrides.'.length) : fieldKey;
    return i18n.exists(`rules:keys.${key}.label`)
      ? t(`rules:keys.${key}.label`)
      : i18n.exists(`settings:fields.${fieldKey}`)
        ? t(`settings:fields.${fieldKey}`)
        : key;
  };
  const scopeTitle = (scope: string, scopeId: string) => {
    if (scope === 'global') return t('rules:origin.layers.GLOBAL');
    if (scope === 'template')
      return `${t('rules:origin.layers.TEMPLATE')} · ${data.templates.templates.find((item) => item.id === scopeId)?.name ?? scopeId}`;
    const layer = scope.toUpperCase();
    return `${i18n.exists(`rules:origin.layers.${layer}`) ? t(`rules:origin.layers.${layer}`) : scope} · ${data.explain.target.id === scopeId ? data.explain.target.name : scopeId}`;
  };
  return (
    <Card className="gap-0 overflow-hidden py-0" data-testid="rules-history">
      {/* collapsed by default: the form comes first, the past is one tap away (and the page is shorter on a phone) */}
      <details className="group">
        <summary className="flex cursor-pointer list-none flex-col gap-1 px-6 py-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          <span className="flex items-center gap-2 text-base leading-none font-semibold">
            <ChevronRight aria-hidden className="h-4 w-4 transition-transform group-open:rotate-90" />
            {t('rules:history.title')}
          </span>
          <span className="pl-6 text-sm text-muted-foreground">{t('rules:history.description')}</span>
        </summary>
        <div className="border-t">
          <ChangeLog
            empty="settings:history.empty"
            fieldLabel={fieldLabel}
            groups={groupEvents(data.history)}
            title={(group) => scopeTitle(group.scope, group.scopeId)}
          />
        </div>
      </details>
    </Card>
  );
}
