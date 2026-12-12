import { useId, useState } from 'react';
import { Link } from 'react-router';
import { Bot, Check, ChevronDown, Copy, Cog, User } from 'lucide-react';
import { Button } from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';
import {
  describeEvent,
  eventDetails,
  isStateField,
  personLabel,
  stateLabelKeys,
  stateWords,
  type AuditEvent,
  type EventChange,
  type ImageRef,
} from '../../lib/audit';
import i18n from '../../i18n';
import { ChangeValue } from '../ChangeLog';
import { formatDate } from '../../lib/formatters';
import { relativeTime } from './format';

const ICONS = { PERSON: User, AI: Bot, SYSTEM: Cog } as const;

/** The name of an actor as the log shows it: a person's e-mail as it is, the job and the system by what they are. */
function actorName(event: AuditEvent, t: (key: string) => string): string {
  const { type, name } = event.actor;
  if (type === 'PERSON') return personLabel(name) || t('audit:actor.system');
  if (type === 'AI') return t('audit:actor.AI');
  return t('audit:actor.SYSTEM');
}

function PhotoOrder({
  label,
  images,
  other,
}: {
  label: string;
  images: readonly ImageRef[];
  other: readonly ImageRef[];
}) {
  const { t } = useTranslation();
  const place = new Map(other.map((image, index) => [image.id, index]));
  return (
    <div className="space-y-1.5">
      <p className="text-xs text-muted-foreground">{label}</p>
      <ol className="flex flex-wrap gap-2" data-testid="audit-photo-order">
        {images.length === 0 ? <li className="text-sm text-muted-foreground">{t('audit:details.empty')}</li> : null}
        {images.map((image, index) => {
          const moved = place.get(image.id) !== index;
          return (
            <li
              className={`relative h-14 w-14 overflow-hidden rounded-lg border bg-muted ${moved ? 'ring-2 ring-warning' : ''}`}
              data-moved={moved}
              key={`${image.id}-${index}`}
              title={image.id}
            >
              {image.thumbUrl ? (
                <img
                  alt={t('audit:details.photoNoPreview', { id: image.id })}
                  className="h-full w-full object-cover"
                  loading="lazy"
                  src={image.thumbUrl}
                />
              ) : (
                <span className="flex h-full w-full items-center justify-center px-1 text-center text-[10px] leading-tight break-all text-muted-foreground">
                  {image.id}
                </span>
              )}
              <span className="absolute bottom-0 left-0 rounded-tr bg-foreground/80 px-1 text-[10px] text-background tabular-nums">
                {index + 1}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** A state code in words: the shared workflow vocabulary first, then the other state labels, then the code as words. */
function stateText(code: string): string {
  const key = stateLabelKeys(code).find((candidate) => i18n.exists(candidate));
  return key ? i18n.t(key) : stateWords(code);
}

const CODE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;
/** In a diff the value stands alone, so it starts with a capital ("To check"); in a sentence it stays lower case. */
const capital = (text: string) => (text ? text[0]!.toUpperCase() + text.slice(1) : text);
const worded = (value: unknown) => (typeof value === 'string' && CODE.test(value) ? capital(stateText(value)) : value);

function fieldLabel(field: string): string {
  const bare = field.replace(/^attribute\./, '');
  return i18n.exists(`audit:fields.${bare}`) ? i18n.t(`audit:fields.${bare}`) : bare;
}

function Change({ change, event }: { change: EventChange; event: AuditEvent }) {
  const { t } = useTranslation();
  if (change.kind === 'images') {
    return (
      <div className="grid gap-3" data-testid="audit-images-diff">
        <PhotoOrder images={change.before} label={t('audit:details.photosBefore')} other={change.after} />
        <PhotoOrder images={change.after} label={t('audit:details.photosAfter')} other={change.before} />
      </div>
    );
  }
  return (
    <div className="grid gap-1 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)] sm:gap-x-4" data-testid="audit-field-diff">
      <dt className="text-xs leading-5 text-muted-foreground">{fieldLabel(change.field)}</dt>
      <dd className="min-w-0 text-sm break-words">
        {isStateField(event, change.field) ? (
          <ChangeValue after={worded(change.after)} before={worded(change.before)} />
        ) : (
          <ChangeValue after={change.after} before={change.before} />
        )}
      </dd>
    </div>
  );
}

function Details({ event, id }: { event: AuditEvent; id: string }) {
  const { t } = useTranslation();
  const details = eventDetails(event);
  const isBatch = Boolean(details.ruleId) || details.sampleIds.length > 0;
  return (
    <div className="space-y-4 border-t bg-muted/30 px-4 py-4 md:pl-[3.75rem]" data-testid="audit-details" id={id}>
      {details.changes.length ? (
        <section aria-label={t('audit:details.changes')} className="space-y-3">
          <h3 className="text-xs font-medium text-muted-foreground">{t('audit:details.changes')}</h3>
          {details.changes.some((change) => change.kind === 'field') ? (
            <dl className="grid gap-3">
              {details.changes.map((change, index) =>
                change.kind === 'field' ? <Change change={change} event={event} key={`field-${index}`} /> : null
              )}
            </dl>
          ) : null}
          {details.changes.map((change, index) =>
            change.kind === 'images' ? <Change change={change} event={event} key={`images-${index}`} /> : null
          )}
        </section>
      ) : (
        <p className="text-sm text-muted-foreground">{t('audit:details.none')}</p>
      )}
      {isBatch ? (
        <section className="space-y-2" data-testid="audit-batch">
          <h3 className="text-xs font-medium text-muted-foreground">{t('audit:details.batch')}</h3>
          {details.ruleId ? (
            <p className="text-sm">
              <span className="text-muted-foreground">{t('audit:details.rule')}: </span>
              <code className="text-xs">{details.ruleId}</code>
            </p>
          ) : null}
          {details.sampleIds.length ? (
            <div>
              <p className="text-xs text-muted-foreground">{t('audit:details.sample')}</p>
              <ul className="mt-1 flex flex-wrap gap-1.5">
                {details.sampleIds.map((sample) => (
                  <li key={sample}>
                    {/^\d{8,14}$/.test(sample) ? (
                      <Link
                        className="touch-min inline-flex items-center rounded-[4px] bg-secondary px-1.5 py-0.5 font-mono text-xs hover:underline"
                        to={`/review/${sample}`}
                      >
                        {sample}
                      </Link>
                    ) : (
                      <span className="rounded-[4px] bg-secondary px-1.5 py-0.5 font-mono text-xs">{sample}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}
      {details.runId || event.requestId ? (
        <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          {details.runId ? (
            <span>
              <span className="text-muted-foreground">{t('audit:details.run')}: </span>
              <code className="text-xs">{details.runId}</code>
            </span>
          ) : null}
          {event.requestId ? (
            <Link
              className="touch-min inline-flex items-center underline-offset-2 hover:underline"
              to={`/runs/${encodeURIComponent(event.requestId)}`}
            >
              {t('audit:details.request')}: <code className="text-xs">{event.requestId}</code>
            </Link>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

/**
 * One event of the log (ui-spec §4.11): who and what in a sentence, the reason under it, the time (exact on hover) and
 * the event id with a copy button. The row opens to what changed. Batch and photo events use the same row.
 */
export function AuditEventRow({ event, now, language }: { event: AuditEvent; now: Date; language: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const panel = useId();
  const sentence = describeEvent(event);
  const params: Record<string, string> = { ...sentence.params, actor: actorName(event, t) };
  if (sentence.key === 'audit:event.ENRICHMENT_END') {
    params.state = i18n.exists(`audit:enrichmentState.${params.state}`)
      ? t(`audit:enrichmentState.${params.state}`)
      : params.state!;
  }
  if (sentence.key === 'audit:event.ATTRIBUTE_CHECKED') {
    params.state = i18n.exists(`audit:checkState.${params.state}`)
      ? t(`audit:checkState.${params.state}`)
      : params.state!;
  }
  const Icon = ICONS[event.actor.type];
  const exact = formatDate(event.at, language);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(event.id);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // no clipboard (an insecure context): the id is on screen and can be selected
    }
  };

  return (
    <li className="bg-card" data-testid={`audit-row-${event.id}`}>
      <div className="flex items-start">
        <button
          aria-controls={panel}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-start gap-3 px-4 py-3 text-left hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
          data-testid="audit-row-toggle"
          type="button"
          onClick={() => setOpen((value) => !value)}
        >
          <span
            aria-hidden
            className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-secondary-foreground"
            data-actor={event.actor.type}
          >
            <Icon className="h-4 w-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span
              className="block text-sm leading-5 font-medium break-words"
              data-testid="audit-sentence"
              title={event.actor.type === 'PERSON' ? event.actor.name : undefined}
            >
              {t(sentence.key, params)}
              {event.actor.type === 'PERSON' && event.actor.name !== params.actor ? (
                <span className="sr-only"> ({event.actor.name})</span>
              ) : null}
            </span>
            {event.reason ? (
              <span className="mt-0.5 line-clamp-2 block text-sm text-muted-foreground" data-testid="audit-row-reason">
                “{event.reason}”
              </span>
            ) : null}
            <span className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
              <time dateTime={event.at} title={`${t('audit:row.exact')}: ${exact}`}>
                {relativeTime(event.at, now, language)}
              </time>
              <span aria-hidden>·</span>
              <span className="font-mono" data-testid="audit-event-id">
                {event.id}
              </span>
            </span>
          </span>
          <ChevronDown
            aria-hidden
            className={`mt-1 h-4 w-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
          />
        </button>
        <Button
          aria-label={t('audit:row.copyId', { id: event.id })}
          className="m-1 shrink-0 text-muted-foreground"
          size="icon"
          title={copied ? t('audit:row.copied') : t('audit:row.copyId', { id: event.id })}
          type="button"
          variant="ghost"
          onClick={() => void copy()}
        >
          {copied ? <Check aria-hidden className="h-4 w-4 text-success" /> : <Copy aria-hidden className="h-4 w-4" />}
        </Button>
      </div>
      {open ? <Details event={event} id={panel} /> : null}
    </li>
  );
}
