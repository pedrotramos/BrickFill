import i18n from '../../i18n';

const language = () => i18n.resolvedLanguage ?? i18n.language ?? 'en';

/** "09 Dec" / "09 dez": the day a row changed, without the clock (the row says when it changed, the tooltip exactly). */
export function shortDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(language(), { day: '2-digit', month: 'short' }).format(date);
}

export function fullDate(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(language(), { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/** "14:40", the freshness of the source data. */
export function clockTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(language(), { hour: '2-digit', minute: '2-digit' }).format(date);
}

/** Today's date for the Overview's description line. */
export function longToday(now = new Date()): string {
  return new Intl.DateTimeFormat(language(), { dateStyle: 'full' }).format(now);
}
