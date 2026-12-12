import { useState } from 'react';
import { Button, Input, Label, Popover, PopoverContent, PopoverTrigger } from '@databricks/appkit-ui/react';
import { Pencil, Plus } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { formatNumber } from '../../lib/formatters';
import { Meter } from './Meter';
import { ROLE_ORDER, limitEffect, toggleRole, validateNewMember, type Member, type Role } from './team-model';

export interface Usage {
  used: number;
  limit: number | null;
}

const checkbox =
  'h-4 w-4 shrink-0 rounded-[4px] border-input accent-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none';

/** The daily limit of one person as an inline popover that states what it means before it is applied (ui-spec §4.10). */
function LimitPopover({
  member,
  defaultLimit,
  median,
  onApply,
}: {
  member: Member;
  defaultLimit: number | null;
  median: number;
  onApply: (limit: number | null) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [useDefault, setUseDefault] = useState(member.dailyProductLimit === null);
  const [value, setValue] = useState(String(member.dailyProductLimit ?? defaultLimit ?? ''));
  const parsed = /^\d{1,7}$/.test(value.trim()) ? Number(value.trim()) : null;
  const effective = useDefault ? defaultLimit : parsed;
  const effect = limitEffect(effective, median);
  const invalid = !useDefault && parsed === null;
  const summary =
    member.dailyProductLimit === null
      ? defaultLimit === null
        ? t('team:people.workspaceDefault')
        : t('team:people.defaultWith', { limit: formatNumber(defaultLimit) })
      : t('team:people.perDay', { count: member.dailyProductLimit });
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setUseDefault(member.dailyProductLimit === null);
          setValue(String(member.dailyProductLimit ?? defaultLimit ?? ''));
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          aria-label={`${t('team:people.limitOf', { person: member.email })}: ${summary}`}
          className="touch-min h-9 justify-start gap-2 px-2 font-normal tabular-nums"
          data-testid={`team-limit-${member.email}`}
          type="button"
          variant="ghost"
        >
          <span>{summary}</span>
          <Pencil aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-3" data-testid="team-limit-popover">
        <p className="text-sm font-semibold">{t('team:people.limitTitle')}</p>
        <label className="touch-min flex items-center gap-2 text-sm">
          <input
            checked={useDefault}
            className={checkbox}
            type="checkbox"
            onChange={(event) => setUseDefault(event.target.checked)}
          />
          {t('team:people.limitUseDefault')}
        </label>
        <div className="space-y-1.5">
          <Label htmlFor={`limit-${member.email}`}>{t('team:people.limitLabel')}</Label>
          <Input
            aria-describedby={`effect-${member.email}`}
            aria-invalid={invalid}
            disabled={useDefault}
            id={`limit-${member.email}`}
            inputMode="numeric"
            value={useDefault ? String(defaultLimit ?? '') : value}
            onChange={(event) => setValue(event.target.value)}
          />
          {invalid ? <p className="text-xs text-destructive">{t('team:people.invalid')}</p> : null}
        </div>
        <p className="text-sm" data-testid="team-limit-effect" id={`effect-${member.email}`}>
          {effect.products === null ? (
            t('team:people.unlimited')
          ) : (
            <>
              {t('team:people.effect', {
                products: formatNumber(effect.products),
                credits: formatNumber(effect.credits),
              })}
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {t('team:people.effectNote', { median })}
              </span>
            </>
          )}
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => setOpen(false)}>
            {t('common:actions.cancel')}
          </Button>
          <Button
            disabled={invalid}
            type="button"
            onClick={() => {
              onApply(useDefault ? null : parsed);
              setOpen(false);
            }}
          >
            {t('team:people.apply')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function AddPerson({ members, onAdd }: { members: readonly Member[]; onAdd: (email: string) => void }) {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [problem, setProblem] = useState<'INVALID_EMAIL' | 'DUPLICATE' | null>(null);
  return (
    <form
      className="flex flex-col gap-2 sm:flex-row sm:items-start"
      data-testid="team-add"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        const found = validateNewMember(email, members);
        setProblem(found);
        if (found) return;
        onAdd(email.trim().toLowerCase());
        setEmail('');
      }}
    >
      <div className="min-w-0 flex-1 space-y-1 sm:max-w-sm">
        <Label className="sr-only" htmlFor="team-add-email">
          {t('team:people.emailLabel')}
        </Label>
        <Input
          aria-describedby={problem ? 'team-add-problem' : undefined}
          aria-invalid={problem !== null}
          autoComplete="off"
          id="team-add-email"
          inputMode="email"
          maxLength={254}
          placeholder={t('team:people.emailPlaceholder')}
          type="email"
          value={email}
          onChange={(event) => {
            setEmail(event.target.value);
            setProblem(null);
          }}
        />
        {problem ? (
          <p className="text-xs text-destructive" id="team-add-problem" role="alert">
            {t(`team:people.${problem}`)}
          </p>
        ) : null}
      </div>
      <Button className="gap-1.5" type="submit" variant="outline">
        <Plus aria-hidden className="h-4 w-4" />
        {t('team:people.addAction')}
      </Button>
    </form>
  );
}

/**
 * The people of the workspace (ui-spec §4.10): roles as toggles, the daily limit, active or not. An administrator edits
 * a draft that the page saves in one go; everybody else sees the same rows without controls. The usage meter is shown
 * only where the server tells it (a person's own usage is in `/api/me`).
 */
export function MemberTable({
  members,
  original,
  meEmail,
  editable,
  defaultLimit,
  median,
  usage,
  showLimits = true,
  onChange,
  onAdd,
}: {
  members: readonly Member[];
  original: readonly Member[];
  meEmail: string;
  editable: boolean;
  defaultLimit: number | null;
  median: number;
  usage: Usage | null;
  /** False for the roster everybody may read: it holds e-mails and roles, not limits or usage. */
  showLimits?: boolean;
  onChange: (next: Member) => void;
  onAdd: (email: string) => void;
}) {
  const { t } = useTranslation();
  const known = new Set(original.map((member) => member.email));
  return (
    <div className="space-y-4" data-testid="team-people">
      {editable ? <AddPerson members={members} onAdd={onAdd} /> : null}
      <div className="overflow-hidden rounded-lg border">
        <table className="stack-table w-full border-collapse text-sm">
          <thead>
            <tr className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
              <th className="px-4 py-2.5 font-medium" scope="col">
                {t('team:people.person')}
              </th>
              <th className="px-4 py-2.5 font-medium" scope="col">
                {t('team:people.rolesColumn')}
              </th>
              {showLimits ? (
                <>
                  <th className="px-4 py-2.5 font-medium" scope="col">
                    {t('team:people.today')}
                  </th>
                  <th className="px-4 py-2.5 font-medium" scope="col">
                    {t('team:people.dailyLimit')}
                  </th>
                  <th className="px-4 py-2.5 font-medium" scope="col">
                    {t('team:people.active')}
                  </th>
                </>
              ) : null}
            </tr>
          </thead>
          <tbody className="divide-y">
            {members.map((member) => {
              const you = member.email === meEmail;
              const mine = you ? usage : null;
              const percent = mine && mine.limit ? Math.min(100, (mine.used / mine.limit) * 100) : 0;
              return (
                <tr
                  className={member.active ? '' : 'bg-muted/30 text-muted-foreground'}
                  data-testid={`team-row-${member.email}`}
                  key={member.email}
                >
                  <td className="px-4 py-3 align-top" data-label={t('team:people.person')}>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-medium text-foreground [overflow-wrap:anywhere] lg:whitespace-nowrap">
                        {member.email}
                      </span>
                      {you ? (
                        <span className="rounded-[4px] bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground">
                          {t('team:people.you')}
                        </span>
                      ) : null}
                      {!member.active ? (
                        <span className="rounded-[4px] bg-secondary px-1.5 py-0.5 text-xs text-muted-foreground">
                          {t('team:people.inactive')}
                        </span>
                      ) : null}
                      {!known.has(member.email) ? (
                        <span className="rounded-[4px] bg-info-soft px-1.5 py-0.5 text-xs text-info">
                          {t('team:people.newTag')}
                        </span>
                      ) : null}
                    </div>
                  </td>
                  <td className="px-4 py-3 align-top" data-label={t('team:people.rolesColumn')}>
                    {editable ? (
                      <fieldset className="flex flex-wrap gap-x-4 gap-y-1">
                        <legend className="sr-only">{t('team:people.rolesOf', { person: member.email })}</legend>
                        {ROLE_ORDER.map((role: Role) => (
                          <label className="touch-min flex items-center gap-2 text-foreground" key={role}>
                            <input
                              checked={member.roles.includes(role)}
                              className={checkbox}
                              data-testid={`team-role-${member.email}-${role}`}
                              type="checkbox"
                              onChange={() => onChange({ ...member, roles: toggleRole(member.roles, role) })}
                            />
                            {t(`team:roles.${role}`)}
                          </label>
                        ))}
                      </fieldset>
                    ) : (
                      <ul className="flex flex-wrap gap-1.5">
                        {member.roles.length ? (
                          member.roles.map((role) => (
                            <li
                              className="rounded-[4px] bg-secondary px-2 py-0.5 text-xs text-secondary-foreground"
                              key={role}
                            >
                              {t(`team:roles.${role}`)}
                            </li>
                          ))
                        ) : (
                          <li className="text-xs text-muted-foreground">{t('team:limits.noRoles')}</li>
                        )}
                      </ul>
                    )}
                  </td>
                  {showLimits ? (
                    <>
                      <td
                        className={`px-4 py-3 align-top ${mine ? '' : 'max-lg:hidden'}`}
                        data-label={t('team:people.today')}
                      >
                        {mine ? (
                          <div className="w-32 space-y-1.5">
                            <span className="text-sm text-foreground tabular-nums">
                              {mine.limit === null
                                ? t('team:people.usedTodayUnlimited', { used: formatNumber(mine.used) })
                                : t('team:people.usedToday', {
                                    used: formatNumber(mine.used),
                                    limit: formatNumber(mine.limit),
                                  })}
                            </span>
                            {mine.limit !== null && mine.limit > 0 ? (
                              <Meter
                                label={t('team:people.usageMeter', { used: mine.used, limit: mine.limit })}
                                tone={percent >= 100 ? 'exhausted' : percent >= 80 ? 'alert' : 'ok'}
                                value={percent}
                              />
                            ) : null}
                          </div>
                        ) : (
                          <span className="text-muted-foreground">
                            <span aria-hidden>–</span>
                            <span className="sr-only">{t('team:people.usageUnknown')}</span>
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top" data-label={t('team:people.dailyLimit')}>
                        {editable ? (
                          <LimitPopover
                            defaultLimit={defaultLimit}
                            key={`${member.email}-${member.dailyProductLimit}`}
                            median={median}
                            member={member}
                            onApply={(limit) => onChange({ ...member, dailyProductLimit: limit })}
                          />
                        ) : (
                          <span className="tabular-nums" data-testid={`team-limit-text-${member.email}`}>
                            {member.dailyProductLimit === null
                              ? defaultLimit === null
                                ? t('team:people.unlimited')
                                : t('team:people.defaultWith', { limit: formatNumber(defaultLimit) })
                              : t('team:people.perDay', {
                                  count: member.dailyProductLimit,
                                })}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top" data-label={t('team:people.active')}>
                        {editable ? (
                          <label className="touch-min flex items-center gap-2 text-foreground">
                            <input
                              aria-label={t('team:people.activeOf', { person: member.email })}
                              checked={member.active}
                              className={checkbox}
                              data-testid={`team-active-${member.email}`}
                              type="checkbox"
                              onChange={(event) => onChange({ ...member, active: event.target.checked })}
                            />
                            <span className="lg:sr-only">
                              {member.active ? t('team:people.active') : t('team:people.inactive')}
                            </span>
                          </label>
                        ) : (
                          <span>{member.active ? t('team:people.active') : t('team:people.inactive')}</span>
                        )}
                      </td>
                    </>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
