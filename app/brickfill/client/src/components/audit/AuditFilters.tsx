import { useEffect, useRef, useState } from 'react';
import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  ToggleGroup,
  ToggleGroupItem,
} from '@databricks/appkit-ui/react';
import { Search, X } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { FILTERABLE_ACTIONS } from './actions';
import { ACTOR_FILTERS, MAX_QUERY, activeAuditFilters, type ActorFilter, type AuditView } from '../../lib/audit';

const ALL = '__all__';
const SEARCH_DEBOUNCE_MS = 300;

function SearchBox({ value, onCommit }: { value: string; onCommit: (q: string) => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState(value);
  const [seen, setSeen] = useState(value);
  // the URL moved (a cleared filter, the back button): the box follows
  if (seen !== value) {
    setSeen(value);
    setText(value);
  }
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const commit = (raw: string) => {
    window.clearTimeout(timer.current);
    const next = raw.trim().slice(0, MAX_QUERY);
    if (next !== value) onCommit(next);
  };
  return (
    <form
      className="relative min-w-0 md:max-w-96 md:min-w-64 md:flex-1"
      role="search"
      onSubmit={(event) => {
        event.preventDefault();
        commit(text);
      }}
    >
      <Search aria-hidden className="absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        aria-label={t('audit:search.label')}
        autoComplete="off"
        className="pr-10 pl-9"
        data-testid="audit-search"
        inputMode="search"
        maxLength={MAX_QUERY}
        placeholder={t('audit:search.placeholder')}
        type="search"
        value={text}
        onBlur={() => commit(text)}
        onChange={(event) => {
          setText(event.target.value);
          window.clearTimeout(timer.current);
          const next = event.target.value;
          timer.current = window.setTimeout(() => commit(next), SEARCH_DEBOUNCE_MS);
        }}
      />
      {text ? (
        <button
          aria-label={t('audit:search.clear')}
          className="touch-min absolute top-1/2 right-1 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          type="button"
          onClick={() => {
            setText('');
            commit('');
          }}
        >
          <X aria-hidden className="h-4 w-4" />
        </button>
      ) : null}
    </form>
  );
}

/**
 * The filters of the audit log (ui-spec §4.11): who (Everyone · People · AI · System) as chips, a search for a product,
 * person or event id, a date range and an event type. Everything is in the URL, so a link reproduces the view.
 */
export function AuditFilters({ view, onChange }: { view: AuditView; onChange: (next: AuditView) => void }) {
  const { t } = useTranslation();
  const active = activeAuditFilters(view);
  return (
    <div className="space-y-3" data-testid="audit-filters">
      <ToggleGroup
        aria-label={t('audit:actor.label')}
        className="flex-wrap justify-start gap-2"
        data-testid="audit-actor"
        type="single"
        value={view.actor}
        variant="outline"
        onValueChange={(value) => {
          // choosing the chosen chip again would clear the group: the log always has a "who"
          if (value) onChange({ ...view, actor: value as ActorFilter });
        }}
      >
        {ACTOR_FILTERS.map((actor) => (
          <ToggleGroupItem
            className="touch-min rounded-[6px] px-3"
            data-testid={`audit-actor-${actor}`}
            key={actor}
            value={actor}
          >
            {t(`audit:actor.${actor}`)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-end">
        <SearchBox value={view.q} onCommit={(q) => onChange({ ...view, q })} />
        <div className="grid grid-cols-2 gap-3 md:flex md:items-end">
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground" htmlFor="audit-from">
              {t('audit:from')}
            </Label>
            <Input
              className="md:w-40"
              data-testid="audit-from"
              id="audit-from"
              max={view.to || undefined}
              type="date"
              value={view.from}
              onChange={(event) => onChange({ ...view, from: event.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground" htmlFor="audit-to">
              {t('audit:to')}
            </Label>
            <Input
              className="md:w-40"
              data-testid="audit-to"
              id="audit-to"
              min={view.from || undefined}
              type="date"
              value={view.to}
              onChange={(event) => onChange({ ...view, to: event.target.value })}
            />
          </div>
        </div>
        <div className="space-y-1 md:w-56">
          <Label className="text-xs text-muted-foreground" htmlFor="audit-action">
            {t('audit:action')}
          </Label>
          <Select
            value={view.action || ALL}
            onValueChange={(value) => onChange({ ...view, action: value === ALL ? '' : value })}
          >
            <SelectTrigger className="w-full" data-testid="audit-action" id="audit-action">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t('audit:allActions')}</SelectItem>
              {FILTERABLE_ACTIONS.map((action) => (
                <SelectItem key={action} value={action}>
                  {t(`audit:actions.${action}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {active > 0 ? (
          <Button
            className="touch-min self-start md:self-end"
            data-testid="audit-clear"
            type="button"
            variant="ghost"
            onClick={() => onChange({ ...view, q: '', from: '', to: '', action: '' })}
          >
            <X aria-hidden className="mr-1 h-4 w-4" />
            {t('audit:clearFilters')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
