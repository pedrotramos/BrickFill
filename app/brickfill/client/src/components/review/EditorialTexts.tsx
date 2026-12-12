import { useTranslation } from '../../i18n/react';

export interface EditorialContent {
  title: string | null;
  shortDescription: string | null;
  metaDescription: string | null;
  faq: { question: string; answer: string }[];
}

function Block({ label, text, empty }: { label: string; text: string | null; empty: string }) {
  return (
    <div className="space-y-1">
      <h3 className="text-xs text-muted-foreground">{label}</h3>
      {/* generated copy is the one place the content font is used (ui-spec §6.2) */}
      <p
        className={`text-base leading-7 break-words [font-family:var(--font-content)] ${text ? '' : 'text-muted-foreground'}`}
      >
        {text || empty}
      </p>
    </div>
  );
}

/**
 * The editorial texts the agent wrote: title, descriptions and FAQ, in the content font, read-only here (they have
 * no evidence to attach; their checks are the validations). The reviewer judges length and wording.
 */
export function EditorialTexts({ content, id }: { content: EditorialContent; id: string }) {
  const { t } = useTranslation();
  const empty = t('product:content.notGenerated');
  return (
    <section
      aria-labelledby={id}
      className="mt-2 space-y-4 border-t px-3 pt-4 pb-2"
      data-testid="editorial-texts"
      id="editorial-texts"
    >
      <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase" id={id}>
        {t('review:editorial.title')}
      </h2>
      <Block empty={empty} label={t('review:editorial.productTitle')} text={content.title} />
      <Block empty={empty} label={t('product:content.shortDescription')} text={content.shortDescription} />
      <Block empty={empty} label={t('product:content.metaDescription')} text={content.metaDescription} />
      {content.faq.length ? (
        <details className="group rounded-md border" data-testid="editorial-faq">
          <summary className="touch-min cursor-pointer list-none px-3 py-2.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {t('review:editorial.faq', { count: content.faq.length })}
          </summary>
          <dl className="space-y-3 border-t px-3 py-3">
            {content.faq.map((item) => (
              <div key={item.question}>
                <dt className="text-sm font-medium">{item.question}</dt>
                <dd className="mt-0.5 text-base leading-7 text-muted-foreground [font-family:var(--font-content)]">
                  {item.answer}
                </dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
    </section>
  );
}
