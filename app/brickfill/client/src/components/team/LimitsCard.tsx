import { useState } from 'react';
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardTitle,
  Input,
  Label,
} from '@databricks/appkit-ui/react';
import { AlertCircle, Pencil } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { errorText } from '../../lib/api-errors';
import { formatNumber } from '../../lib/formatters';
import { isVersionConflict, saveLimits, type LimitsDraft } from './use-team';
import { toggleRole, type Role, type WorkspaceLimits } from './team-model';

const checkbox =
  'h-4 w-4 shrink-0 rounded-[4px] border-input accent-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none';

/** A whole number from 0 as text, or null when the text is not one. */
const whole = (text: string, min: number, max: number): number | null =>
  /^\d{1,10}$/.test(text.trim()) && Number(text.trim()) >= min && Number(text.trim()) <= max
    ? Number(text.trim())
    : null;

function LimitField({
  id,
  label,
  value,
  unlimited,
  onValue,
  onUnlimited,
  invalid,
}: {
  id: string;
  label: string;
  value: string;
  unlimited: boolean;
  onValue: (value: string) => void;
  onUnlimited: (unlimited: boolean) => void;
  invalid: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <Input
          aria-invalid={invalid}
          className="w-36"
          disabled={unlimited}
          id={id}
          inputMode="numeric"
          value={unlimited ? '' : value}
          onChange={(event) => onValue(event.target.value)}
        />
        <label className="touch-min flex items-center gap-2 text-sm">
          <input
            checked={unlimited}
            className={checkbox}
            type="checkbox"
            onChange={(event) => onUnlimited(event.target.checked)}
          />
          {t('team:limits.unlimitedToggle')}
        </label>
      </div>
      {invalid ? <p className="text-xs text-destructive">{t('team:limits.invalid')}</p> : null}
    </div>
  );
}

function Editor({
  limits,
  onCancel,
  onSaved,
  onReload,
}: {
  limits: WorkspaceLimits;
  onCancel: () => void;
  onSaved: (limits: WorkspaceLimits) => void;
  onReload: () => void;
}) {
  const { t } = useTranslation();
  const [daily, setDaily] = useState(String(limits.defaultDailyProductLimit ?? ''));
  const [dailyOff, setDailyOff] = useState(limits.defaultDailyProductLimit === null);
  const [monthly, setMonthly] = useState(String(limits.monthlyCreditBudget ?? ''));
  const [monthlyOff, setMonthlyOff] = useState(limits.monthlyCreditBudget === null);
  const [alert, setAlert] = useState(String(limits.alertPercent));
  const [roles, setRoles] = useState<Role[]>(limits.defaultRoles);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; conflict: boolean } | null>(null);

  const dailyValue = dailyOff ? null : whole(daily, 0, 1_000_000);
  const monthlyValue = monthlyOff ? null : whole(monthly, 0, 2_000_000_000);
  const alertValue = whole(alert, 1, 100);
  const valid = (dailyOff || dailyValue !== null) && (monthlyOff || monthlyValue !== null) && alertValue !== null;

  const save = async () => {
    if (!valid || alertValue === null) return;
    const draft: LimitsDraft = {
      defaultDailyProductLimit: dailyValue,
      monthlyCreditBudget: monthlyValue,
      alertPercent: alertValue,
      defaultRoles: roles.filter((role) => role !== 'ADMIN'),
    };
    setSaving(true);
    setError(null);
    try {
      const saved = await saveLimits(draft, limits.version, reason);
      onSaved(saved ?? { ...limits, ...draft, version: limits.version + 1 });
    } catch (caught) {
      setError({ message: errorText(caught, 'errors:TEAM_SAVE_FAILED'), conflict: isVersionConflict(caught) });
      setSaving(false);
    }
  };

  return (
    <form
      className="space-y-4"
      data-testid="team-limits-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <LimitField
        id="limit-daily"
        invalid={!dailyOff && dailyValue === null}
        label={t('team:limits.defaultDaily')}
        unlimited={dailyOff}
        value={daily}
        onUnlimited={setDailyOff}
        onValue={setDaily}
      />
      <LimitField
        id="limit-monthly"
        invalid={!monthlyOff && monthlyValue === null}
        label={t('team:limits.monthly')}
        unlimited={monthlyOff}
        value={monthly}
        onUnlimited={setMonthlyOff}
        onValue={setMonthly}
      />
      <div className="space-y-1.5">
        <Label htmlFor="limit-alert">{t('team:limits.alertPercent')} (%)</Label>
        <Input
          aria-invalid={alertValue === null}
          className="w-24"
          id="limit-alert"
          inputMode="numeric"
          value={alert}
          onChange={(event) => setAlert(event.target.value)}
        />
        {alertValue === null ? <p className="text-xs text-destructive">{t('team:limits.invalidPercent')}</p> : null}
      </div>
      <fieldset className="space-y-1">
        <legend className="text-sm font-medium">{t('team:limits.defaultRoles')}</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {(['REVIEWER', 'REQUESTER', 'RULES_EDITOR'] as const).map((role) => (
            <label className="touch-min flex items-center gap-2 text-sm" key={role}>
              <input
                checked={roles.includes(role)}
                className={checkbox}
                type="checkbox"
                onChange={() => setRoles(toggleRole(roles, role))}
              />
              {t(`team:roles.${role}`)}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{t('team:limits.defaultRolesHint')}</p>
      </fieldset>
      <div className="space-y-1.5">
        <Label htmlFor="limit-reason">{t('team:limits.reason')}</Label>
        <Input id="limit-reason" maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
        <p className="text-xs text-muted-foreground">{t('team:limits.reasonHint')}</p>
      </div>
      {error ? (
        <Alert variant="destructive">
          <AlertCircle aria-hidden className="h-4 w-4" />
          <AlertDescription className="flex flex-wrap items-center gap-3">
            {error.message}
            {error.conflict ? (
              <Button size="sm" type="button" variant="outline" onClick={onReload}>
                {t('team:limits.reload')}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button disabled={saving} type="button" variant="outline" onClick={onCancel}>
          {t('team:limits.cancel')}
        </Button>
        <Button disabled={!valid || saving} type="submit">
          {saving ? t('common:actions.saving') : t('team:limits.save')}
        </Button>
      </div>
    </form>
  );
}

/** The workspace limits (default daily limit, monthly credits, alert, roles of new people): read-only until an administrator edits. */
export function LimitsCard({
  limits,
  editable,
  onSaved,
  onReload,
}: {
  limits: WorkspaceLimits;
  editable: boolean;
  onSaved: (limits: WorkspaceLimits) => void;
  onReload: () => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const row = (label: string, value: string, testId: string) => (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-medium tabular-nums" data-testid={testId}>
        {value}
      </dd>
    </div>
  );
  return (
    <Card className="gap-3 py-5" data-testid="team-limits">
      <div className="flex items-start justify-between gap-3 px-5">
        <CardTitle className="text-sm font-semibold">{t('team:limits.heading')}</CardTitle>
        {editable && !editing ? (
          <Button className="gap-1.5" size="sm" type="button" variant="outline" onClick={() => setEditing(true)}>
            <Pencil aria-hidden className="h-3.5 w-3.5" />
            {t('team:limits.edit')}
          </Button>
        ) : null}
      </div>
      <CardContent className="px-5">
        {editing ? (
          <Editor
            limits={limits}
            onCancel={() => setEditing(false)}
            onReload={() => {
              setEditing(false);
              onReload();
            }}
            onSaved={(saved) => {
              setEditing(false);
              onSaved(saved);
            }}
          />
        ) : (
          <dl className="grid gap-2.5 text-sm">
            {row(
              t('team:limits.defaultDaily'),
              limits.defaultDailyProductLimit === null
                ? t('team:limits.unlimited')
                : t('team:limits.perDay', {
                    count: limits.defaultDailyProductLimit,
                    formatted: formatNumber(limits.defaultDailyProductLimit),
                  }),
              'team-limits-daily'
            )}
            {row(
              t('team:limits.monthly'),
              limits.monthlyCreditBudget === null
                ? t('team:limits.unlimited')
                : t('team:limits.credits', {
                    count: limits.monthlyCreditBudget,
                    formatted: formatNumber(limits.monthlyCreditBudget),
                  }),
              'team-limits-monthly'
            )}
            {row(
              t('team:limits.alertPercent'),
              t('team:limits.percent', { count: limits.alertPercent }),
              'team-limits-alert'
            )}
            {row(
              t('team:limits.defaultRoles'),
              limits.defaultRoles.length
                ? limits.defaultRoles.map((role) => t(`team:roles.${role}`)).join(', ')
                : t('team:limits.noRoles'),
              'team-limits-roles'
            )}
          </dl>
        )}
      </CardContent>
    </Card>
  );
}
