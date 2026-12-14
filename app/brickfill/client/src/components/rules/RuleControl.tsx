import { useState } from 'react';
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@databricks/appkit-ui/react';
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { KNOWN_TOKENS, useTokenLabel } from '../../lib/template-tokens';
import type { OverrideSpec } from '../../lib/settings';

const asList = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

/** The order of the title's parts: chips with up, down and remove, and a field to add a part. */
function OrderedParts({
  id,
  label,
  value,
  max,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  value: string[];
  max: number;
  disabled?: boolean;
  onChange: (next: string[]) => void;
}) {
  const { t } = useTranslation();
  const tokenLabel = useTokenLabel();
  const [custom, setCustom] = useState('');
  const move = (index: number, by: number) => {
    const next = [...value];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item!);
    onChange(next);
  };
  const add = (token: string) => {
    const clean = token.trim();
    if (clean && !value.includes(clean) && value.length < max) onChange([...value, clean]);
  };
  const available = KNOWN_TOKENS.filter((token) => !value.includes(token));
  return (
    <div className="space-y-2" data-testid="rule-title-order">
      <ol aria-label={label} className="flex flex-wrap gap-2" id={id}>
        {value.map((token, index) => (
          <li className="flex items-center gap-0.5 rounded-full border bg-card py-0.5 pr-0.5 pl-3 text-sm" key={token}>
            <span className="mr-1">
              <span aria-hidden className="mr-1.5 text-xs text-muted-foreground tabular-nums">
                {index + 1}
              </span>
              {tokenLabel(token)}
            </span>
            <Button
              aria-label={`${t('rules:rule.up')}: ${tokenLabel(token)}`}
              className="touch-min size-7 rounded-full"
              disabled={disabled || index === 0}
              size="icon"
              type="button"
              variant="ghost"
              onClick={() => move(index, -1)}
            >
              <ArrowUp aria-hidden className="h-3.5 w-3.5" />
            </Button>
            <Button
              aria-label={`${t('rules:rule.down')}: ${tokenLabel(token)}`}
              className="touch-min size-7 rounded-full"
              disabled={disabled || index === value.length - 1}
              size="icon"
              type="button"
              variant="ghost"
              onClick={() => move(index, 1)}
            >
              <ArrowDown aria-hidden className="h-3.5 w-3.5" />
            </Button>
            <Button
              aria-label={t('rules:rule.remove', { name: tokenLabel(token) })}
              className="touch-min size-7 rounded-full"
              disabled={disabled}
              size="icon"
              type="button"
              variant="ghost"
              onClick={() => onChange(value.filter((item) => item !== token))}
            >
              <X aria-hidden className="h-3.5 w-3.5" />
            </Button>
          </li>
        ))}
      </ol>
      {!disabled && value.length < max ? (
        <div className="flex flex-wrap items-center gap-2">
          {available.length ? (
            <Select value="" onValueChange={add}>
              <SelectTrigger aria-label={t('rules:rule.addToken')} className="w-48">
                <SelectValue placeholder={t('rules:rule.addToken')} />
              </SelectTrigger>
              <SelectContent>
                {available.map((token) => (
                  <SelectItem key={token} value={token}>
                    {tokenLabel(token)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <form
            className="flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              add(custom);
              setCustom('');
            }}
          >
            <Input
              aria-label={t('rules:rule.addTokenPh')}
              className="w-40"
              maxLength={40}
              placeholder={t('rules:rule.addTokenPh')}
              value={custom}
              onChange={(event) => setCustom(event.target.value)}
            />
            <Button
              aria-label={t('rules:rule.addToken')}
              className="touch-min"
              disabled={!custom.trim()}
              size="icon"
              type="submit"
              variant="outline"
            >
              <Plus aria-hidden className="h-4 w-4" />
            </Button>
          </form>
        </div>
      ) : null}
    </div>
  );
}

/** One input per kind of rule, edited as the draft value; `onChange(undefined)` puts the server's value back. */
export function RuleControl({
  ruleKey,
  spec,
  value,
  label,
  disabled,
  onChange,
}: {
  ruleKey: string;
  spec: OverrideSpec | undefined;
  value: unknown;
  label: string;
  disabled?: boolean;
  onChange: (next: unknown) => void;
}) {
  const { t, i18n } = useTranslation();
  const id = `rule-${ruleKey}`;
  if (!spec)
    return (
      <p className="text-sm break-words">{Array.isArray(value) ? asList(value).join(' / ') : String(value ?? '—')}</p>
    );
  switch (spec.type) {
    case 'integer':
      return (
        <Input
          aria-label={label}
          className="max-w-40 tabular-nums"
          disabled={disabled}
          id={id}
          inputMode="numeric"
          max={spec.maximum}
          min={spec.minimum}
          type="number"
          value={typeof value === 'number' ? String(value) : ''}
          onChange={(event) => onChange(event.target.value === '' ? undefined : Number(event.target.value))}
        />
      );
    case 'boolean':
      return (
        <Select disabled={disabled} value={String(value === true)} onValueChange={(next) => onChange(next === 'true')}>
          <SelectTrigger aria-label={label} className="w-40" id={id}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="true">{t('rules:rule.yes')}</SelectItem>
            <SelectItem value="false">{t('rules:rule.no')}</SelectItem>
          </SelectContent>
        </Select>
      );
    case 'enum':
      return (
        <Select disabled={disabled} value={typeof value === 'string' ? value : ''} onValueChange={onChange}>
          <SelectTrigger aria-label={label} className="w-64 max-w-full" id={id}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {spec.values.map((item) => (
              <SelectItem key={item} value={item}>
                {i18n.exists(`rules:keys.${ruleKey}.values.${item}`) ? t(`rules:keys.${ruleKey}.values.${item}`) : item}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    case 'string_list':
      return ruleKey === 'title_order' ? (
        <OrderedParts
          disabled={disabled}
          id={id}
          label={label}
          max={spec.max_items}
          value={asList(value)}
          onChange={(next) => onChange(next)}
        />
      ) : (
        <Textarea
          aria-label={label}
          className="max-w-xl"
          disabled={disabled}
          id={id}
          rows={3}
          value={asList(value).join('\n')}
          onChange={(event) =>
            onChange(
              event.target.value
                .split('\n')
                .map((item) => item.slice(0, spec.max_length))
                .slice(0, spec.max_items)
            )
          }
        />
      );
    case 'sections':
      return (
        <p className="text-sm text-muted-foreground">
          {Array.isArray(value) && value.length
            ? asList((value as { section?: unknown }[]).map((item) => item.section)).join(' · ')
            : t('rules:rule.empty')}
        </p>
      );
  }
}
