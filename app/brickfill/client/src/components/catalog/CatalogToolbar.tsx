import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  ToggleGroup,
  ToggleGroupItem,
} from '@databricks/appkit-ui/react';
import { Search, SlidersHorizontal, X } from 'lucide-react';
import { CategoryCombobox } from '../CategoryCombobox';
import { useTranslation } from '../../i18n/react';
import type { CategoryOption } from '../../lib/category-tree';
import type { SubCounts, TabCounts } from '../../lib/catalog-query';
import {
  CATALOG_SORTS,
  CATALOG_SUBS,
  CATALOG_TABS,
  activeFilters,
  hasMoreToTheRight,
  normalizeSearch,
  withoutFilter,
  type CatalogSort,
  type CatalogSub,
  type CatalogTab,
  type CatalogView,
  type FilterKey,
} from '../../lib/catalog-url';
import { formatNumber } from '../../lib/formatters';

/*
 * The phone state tabs scroll inside the TabsList itself (index.css makes `[data-slot=tabs-list]` the scroller and gives
 * it a static fade). The fade here follows the scroll position instead: shown while tabs are hidden past the right edge,
 * gone at the end. Inline styles win over that stylesheet rule; from md up, nothing is hidden and nothing fades.
 */
const FADE: CSSProperties = {
  maskImage: 'linear-gradient(to right, #000 calc(100% - 2.5rem), transparent)',
  WebkitMaskImage: 'linear-gradient(to right, #000 calc(100% - 2.5rem), transparent)',
};
const NO_FADE: CSSProperties = { maskImage: 'none', WebkitMaskImage: 'none' };

/** Tracks whether the scroller hides tabs to the right, on scroll and on resize (rotation, a longer locale). */
function useRightOverflow<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setMore(hasMoreToTheRight(node));
    measure();
    node.addEventListener('scroll', measure, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    for (const child of Array.from(node.children)) observer.observe(child);
    return () => {
      node.removeEventListener('scroll', measure);
      observer.disconnect();
    };
  }, []);
  return { ref, more };
}

/** How long after the last keystroke the search is put in the URL (Enter or leaving the box does it at once). */
const SEARCH_DEBOUNCE_MS = 300;

function SearchBox({ value, onCommit }: { value: string; onCommit: (q: string) => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState(value);
  const [seen, setSeen] = useState(value);
  // the URL moved (a removed chip, the back button): the box follows
  if (seen !== value) {
    setSeen(value);
    setText(value);
  }
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const commit = (raw: string) => {
    window.clearTimeout(timer.current);
    const { q } = normalizeSearch(raw);
    if (q !== value) onCommit(q);
  };
  const { gtin } = normalizeSearch(text);
  return (
    <div className="min-w-0 md:max-w-96 md:min-w-64 md:flex-1">
      <form
        className="relative"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          commit(text);
        }}
      >
        <Search aria-hidden className="absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          aria-label={t('catalog:search.label')}
          autoComplete="off"
          className="pr-9 pl-9"
          data-testid="catalog-search"
          inputMode="search"
          maxLength={200}
          placeholder={t('catalog:search.placeholder')}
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
            aria-label={t('catalog:search.clear')}
            className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 [@media(pointer:coarse)]:size-11 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            type="button"
            onClick={() => {
              setText('');
              commit('');
            }}
          >
            <X aria-hidden className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </form>
      {gtin ? (
        <p className="mt-1 text-xs text-muted-foreground tabular-nums" data-testid="catalog-search-gtin" role="status">
          {t('catalog:search.gtin', { gtin })}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The seven state tabs with counts and, inside "Needs review", its three chips; then the search, category and sort
 * row and the removable chips of the active filters. `children` is the tab panel (the results). Every change goes
 * through `onChange`, which writes the URL: this component keeps no filter state of its own.
 */
export function CatalogToolbar({
  view,
  onChange,
  tabs,
  subs,
  signalsAvailable,
  categories,
  children,
}: {
  view: CatalogView;
  onChange: (next: CatalogView) => void;
  tabs: TabCounts;
  subs: SubCounts;
  signalsAvailable: boolean;
  categories: CategoryOption[];
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const { ref: tabsRef, more: tabsHideMore } = useRightOverflow<HTMLDivElement>();
  const chips = activeFilters(view);
  // the tab and its chip are already on screen as the selected ones; only the search and the category need a chip
  const removable = chips.filter((chip) => chip.key === 'q' || chip.key === 'category');
  // sort by impact is only offered with signals (the server refuses it otherwise), but a link may already carry it
  const sorts = CATALOG_SORTS.filter((sort) => sort !== 'impact' || signalsAvailable || view.sort === 'impact');
  const chipLabel = (key: FilterKey, value: string) => {
    switch (key) {
      case 'tab':
        return t(`catalog:tabs.${value as CatalogTab}`);
      case 'sub':
        return t(`catalog:subs.${value as CatalogSub}`);
      case 'q':
        return t('catalog:filters.searchChip', { value });
      case 'category':
        return t('catalog:filters.categoryChip', { value });
    }
  };

  return (
    <Tabs
      className="gap-4"
      value={view.tab}
      onValueChange={(tab) => onChange({ ...view, tab: tab as CatalogTab, sub: null })}
    >
      {/* seven tabs do not fit a phone: they scroll, and the right edge fades while more are hidden */}
      <div data-testid="catalog-tabs">
        <TabsList
          aria-label={t('catalog:tabs.label')}
          data-overflow={tabsHideMore ? 'more' : 'end'}
          ref={tabsRef}
          style={tabsHideMore ? FADE : NO_FADE}
        >
          {CATALOG_TABS.map((tab) => (
            <TabsTrigger
              className="shrink-0 gap-1.5 [@media(pointer:coarse)]:min-w-11"
              data-testid={`catalog-tab-${tab}`}
              key={tab}
              value={tab}
            >
              {t(`catalog:tabs.${tab}`)}
              <span className="text-xs font-normal text-muted-foreground tabular-nums">{formatNumber(tabs[tab])}</span>
            </TabsTrigger>
          ))}
        </TabsList>
      </div>

      {view.tab === 'review' ? (
        <ToggleGroup
          aria-label={t('catalog:subs.label')}
          className="flex-wrap"
          data-testid="catalog-subs"
          size="sm"
          spacing={2}
          type="single"
          value={view.sub ?? 'all'}
          variant="outline"
          onValueChange={(value) => {
            // a click on the chip already chosen would clear it: keep it (the "All" chip is the way back)
            if (!value) return;
            onChange({ ...view, sub: value === 'all' ? null : (value as CatalogSub) });
          }}
        >
          {(['all', ...CATALOG_SUBS] as const).map((sub) => (
            <ToggleGroupItem
              className="touch-min gap-1.5 data-[state=on]:bg-secondary data-[state=on]:text-secondary-foreground"
              data-testid={`catalog-sub-${sub}`}
              key={sub}
              value={sub}
            >
              {t(`catalog:subs.${sub}`)}
              <span className="text-xs text-muted-foreground tabular-nums">
                {formatNumber(sub === 'all' ? tabs.review : subs[sub])}
              </span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      ) : null}

      <section aria-labelledby="catalog-filters-title" className="grid gap-2 md:flex md:flex-wrap md:items-start">
        <h2 className="sr-only" id="catalog-filters-title">
          {t('catalog:filters.title')}
        </h2>
        <SearchBox value={view.q} onCommit={(q) => onChange({ ...view, q })} />
        <Button
          aria-controls="catalog-filters"
          aria-expanded={filtersOpen}
          className="justify-between md:hidden"
          variant="outline"
          onClick={() => setFiltersOpen(!filtersOpen)}
        >
          <span className="inline-flex items-center gap-2">
            <SlidersHorizontal aria-hidden className="h-4 w-4" />
            {filtersOpen ? t('catalog:filters.hide') : t('catalog:filters.show')}
          </span>
          {chips.length ? (
            <span className="text-xs text-muted-foreground">
              {t('catalog:filters.active', { count: chips.length })}
            </span>
          ) : null}
        </Button>
        <div className={`${filtersOpen ? 'grid' : 'hidden'} gap-2 md:flex md:gap-2`} id="catalog-filters">
          <div className="w-full md:w-60 [&_[data-slot=button]]:h-8">
            <CategoryCombobox
              allLabel={t('catalog:filters.allCategories')}
              label={t('catalog:filters.categoryLabel')}
              options={categories}
              placeholder={t('catalog:filters.allCategories')}
              value={categories.find((item) => item.name === view.category)?.id ?? (view.category || null)}
              onChange={(_value, option) => onChange({ ...view, category: option?.name ?? '' })}
            />
          </div>
          <Select value={view.sort} onValueChange={(sort) => onChange({ ...view, sort: sort as CatalogSort })}>
            <SelectTrigger
              aria-label={t('catalog:filters.sortLabel')}
              className="h-8 w-full md:w-auto"
              data-testid="catalog-sort"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {sorts.map((sort) => (
                <SelectItem key={sort} value={sort}>
                  {t(`catalog:sort.${sort}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </section>

      {removable.length ? (
        <ul aria-label={t('catalog:filters.activeList')} className="flex flex-wrap gap-2" data-testid="catalog-chips">
          {removable.map((chip) => (
            <li key={chip.key}>
              <button
                aria-label={t('catalog:filters.remove', { filter: chipLabel(chip.key, chip.value) })}
                className="touch-min inline-flex max-w-full items-center gap-1.5 rounded-md border bg-card px-2 py-1 text-xs hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                data-testid={`catalog-chip-${chip.key}`}
                type="button"
                onClick={() => onChange(withoutFilter(view, chip.key))}
              >
                <span className="truncate">{chipLabel(chip.key, chip.value)}</span>
                <X aria-hidden className="h-3 w-3 shrink-0 text-muted-foreground" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <TabsContent className="space-y-4" value={view.tab}>
        {children}
      </TabsContent>
    </Tabs>
  );
}
