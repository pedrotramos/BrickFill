import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { AlertCircle, CircleCheck, Info, Lock } from 'lucide-react';
import { useTranslation } from '../i18n/react';
import { useDelayedFlag } from '../components/catalog/useDelayedFlag';
import { PageHeader, RefreshButton } from '../components/PageHeader';
import { BudgetCard, type BudgetSummary } from '../components/team/BudgetCard';
import { LimitsCard } from '../components/team/LimitsCard';
import { MemberTable } from '../components/team/MemberTable';
import { Meter } from '../components/team/Meter';
import { RoleMatrix } from '../components/team/RoleMatrix';
import { memberChanges, wouldLoseLastAdmin, type Member, type RosterEntry } from '../components/team/team-model';
import { saveMembers, useMe, useRoster, useTeam, type Me, type TeamData } from '../components/team/use-team';
import { errorText } from '../lib/api-errors';
import { formatNumber } from '../lib/formatters';

function Loading() {
  return (
    <div aria-hidden className="grid gap-4" data-testid="team-loading">
      <div className="grid gap-4 lg:grid-cols-2">
        <Skeleton className="h-52 rounded-lg" />
        <Skeleton className="h-52 rounded-lg" />
      </div>
      <Skeleton className="h-64 rounded-lg" />
    </div>
  );
}

function LoadFailed({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <Alert data-testid="team-error" variant="destructive">
      <AlertCircle aria-hidden className="h-4 w-4" />
      <AlertTitle>{t('team:loadError')}</AlertTitle>
      <AlertDescription className="flex flex-wrap items-center gap-3">
        {message}
        <Button size="sm" type="button" variant="outline" onClick={onRetry}>
          {t('team:retry')}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

/** The part of the page that follows an administrator's edits: a draft of the people, saved in one go with a reason. */
function Administration({
  me,
  data,
  onData,
  onReload,
  reloadMe,
}: {
  me: Me;
  data: TeamData;
  onData: (data: TeamData) => void;
  onReload: () => void;
  reloadMe: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Member[]>(data.members);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // a fresh load (or a save) is the new starting point of the draft
  useEffect(() => {
    setDraft(data.members);
  }, [data.members]);

  const changes = useMemo(() => memberChanges(data.members, draft), [data.members, draft]);
  const lastAdmin = wouldLoseLastAdmin(draft, data.members);
  const median = data.budget?.medianCredits ?? 8;
  const defaultLimit = data.limits?.defaultDailyProductLimit ?? null;

  const change = (next: Member) => {
    setSaved(false);
    setDraft((current) => current.map((member) => (member.email === next.email ? next : member)));
  };
  const add = (email: string) => {
    setSaved(false);
    setDraft((current) => [
      ...current,
      { email, roles: data.limits?.defaultRoles ?? [], dailyProductLimit: null, active: true },
    ]);
  };
  const discard = () => {
    setDraft(data.members);
    setReason('');
    setError(null);
  };
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const listing = await saveMembers(changes, reason);
      onData({ ...data, members: listing.members, limits: listing.limits ?? data.limits });
      setReason('');
      setSaved(true);
      reloadMe();
    } catch (caught) {
      setError(errorText(caught, 'errors:TEAM_SAVE_FAILED'));
    } finally {
      setSaving(false);
    }
  };

  const budget: BudgetSummary | null = data.budget
    ? {
        used: data.budget.used,
        monthly: data.budget.monthly,
        alertPercent: data.budget.alertPercent,
        reserved: data.budget.reserved,
        medianCredits: data.budget.medianCredits,
        month: data.budget.month,
      }
    : me.budget
      ? { used: me.budget.used, monthly: me.budget.monthly, alertPercent: me.budget.alertPercent }
      : null;

  return (
    <>
      <div className="grid gap-4 lg:grid-cols-2">
        {budget ? <BudgetCard budget={budget} /> : null}
        {data.limits ? (
          <LimitsCard
            editable
            limits={data.limits}
            onReload={onReload}
            onSaved={(limits) => onData({ ...data, limits })}
          />
        ) : null}
      </div>
      <Card className="gap-3 py-5" data-testid="team-people-card">
        <CardHeader className="px-5">
          <CardTitle className="text-sm font-semibold">
            {t('team:people.heading')}
            <span className="ml-2 font-normal text-muted-foreground">
              {t('team:people.count', { count: draft.length })}
            </span>
          </CardTitle>
          <p className="text-xs text-muted-foreground">{t('team:people.inactiveHint')}</p>
        </CardHeader>
        <CardContent className="px-5">
          {draft.length === 0 ? (
            <p className="mb-4 text-sm text-muted-foreground" data-testid="team-empty">
              {t('team:people.empty')} {t('team:people.emptyHint')}
            </p>
          ) : null}
          <MemberTable
            defaultLimit={defaultLimit}
            editable
            meEmail={me.email}
            median={median}
            members={draft}
            original={data.members}
            usage={{ used: me.limits.usedToday, limit: me.limits.dailyProducts }}
            onAdd={add}
            onChange={change}
          />
        </CardContent>
      </Card>
      {saved && changes.length === 0 ? (
        <p className="flex items-center gap-2 text-sm text-success" data-testid="team-saved" role="status">
          <CircleCheck aria-hidden className="h-4 w-4" />
          {t('team:people.saved')}
        </p>
      ) : null}
      {changes.length ? (
        <div
          className="sticky bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-10 rounded-lg border bg-card p-4 shadow-md md:bottom-4"
          data-testid="team-save-bar"
        >
          <div className="flex flex-col gap-3 md:flex-row md:items-end">
            <p className="text-sm font-medium md:pb-2" role="status">
              {t('team:people.changes', { count: changes.length })}
            </p>
            <div className="min-w-0 flex-1 space-y-1.5">
              <Label htmlFor="team-reason">{t('team:people.reasonLabel')}</Label>
              <Input
                id="team-reason"
                maxLength={500}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>
            <div className="flex gap-2">
              <Button disabled={saving} type="button" variant="outline" onClick={discard}>
                {t('team:people.discard')}
              </Button>
              <Button disabled={saving || lastAdmin} type="button" onClick={() => void save()}>
                {saving ? t('team:people.saving') : t('team:people.save')}
              </Button>
            </div>
          </div>
          {lastAdmin ? (
            <p className="mt-3 text-sm text-destructive" data-testid="team-last-admin" role="alert">
              {t('team:people.lastAdmin')}
            </p>
          ) : null}
          {error ? (
            <p className="mt-3 text-sm text-destructive" data-testid="team-save-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

const rosterMembers = (entries: readonly RosterEntry[]): Member[] =>
  entries.map((entry) => ({ ...entry, dailyProductLimit: null, active: true }));

/** What everybody else sees: their own access, the month's credits and the roles, with the reason it is read-only. */
function ReadOnly({ me }: { me: Me }) {
  const { t } = useTranslation();
  const { roster, reload: reloadRoster } = useRoster(true);
  const limit = me.limits.dailyProducts;
  const percent = limit ? Math.min(100, (me.limits.usedToday / limit) * 100) : 0;
  return (
    <>
      <Alert data-testid="team-readonly" role="note">
        <Lock aria-hidden className="h-4 w-4" />
        <AlertTitle>{t('team:readOnly.title')}</AlertTitle>
        <AlertDescription>{t('team:readOnly.body')}</AlertDescription>
      </Alert>
      <div className="grid gap-4 lg:grid-cols-2">
        {me.budget ? (
          <BudgetCard
            budget={{ used: me.budget.used, monthly: me.budget.monthly, alertPercent: me.budget.alertPercent }}
          />
        ) : null}
        <Card className="gap-3 py-5" data-testid="team-yours">
          <CardHeader className="px-5">
            <CardTitle className="text-sm font-semibold">{t('team:yours.heading')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 px-5">
            <p className="text-2xl leading-none font-semibold tabular-nums" data-testid="team-yours-summary">
              {limit === null
                ? t('team:yours.usedUnlimited', { used: formatNumber(me.limits.usedToday) })
                : t('team:yours.used', { used: formatNumber(me.limits.usedToday), limit: formatNumber(limit) })}
            </p>
            {limit ? (
              <MeterOf label={t('team:yours.meter', { used: me.limits.usedToday, limit })} percent={percent} />
            ) : null}
            <p className="text-xs text-muted-foreground">{t('team:yours.hint')}</p>
          </CardContent>
        </Card>
      </div>
      <Card className="gap-3 py-5" data-testid="team-people-card">
        <CardHeader className="px-5">
          <CardTitle className="text-sm font-semibold">
            {t('team:people.heading')}
            {roster.status === 'ready' ? (
              <span className="ml-2 font-normal text-muted-foreground">
                {t('team:people.count', { count: roster.data.length })}
              </span>
            ) : null}
          </CardTitle>
          <p className="flex items-start gap-2 text-xs text-muted-foreground">
            <Info aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {t('team:people.rosterNote')}
          </p>
        </CardHeader>
        <CardContent className="px-5">
          {roster.status === 'error' ? (
            <Alert data-testid="team-roster-error" variant="destructive">
              <AlertCircle aria-hidden className="h-4 w-4" />
              <AlertDescription className="flex flex-wrap items-center gap-3">
                {roster.message}
                <Button size="sm" type="button" variant="outline" onClick={reloadRoster}>
                  {t('team:retry')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : roster.status === 'loading' ? (
            <Skeleton aria-hidden className="h-24 rounded-lg" />
          ) : (
            <MemberTable
              defaultLimit={null}
              editable={false}
              meEmail={me.email}
              median={8}
              members={rosterMembers(roster.data)}
              original={rosterMembers(roster.data)}
              showLimits={false}
              usage={null}
              onAdd={() => undefined}
              onChange={() => undefined}
            />
          )}
        </CardContent>
      </Card>
    </>
  );
}

function MeterOf({ label, percent }: { label: string; percent: number }) {
  return <Meter label={label} tone={percent >= 100 ? 'exhausted' : percent >= 80 ? 'alert' : 'ok'} value={percent} />;
}

/**
 * The team (ui-spec §4.10): the month's credits, the workspace limits, the people with their roles and daily limits,
 * and what each role can do. Everybody sees it; only an administrator edits it, and everybody else is told why.
 */
export function TeamPage() {
  const { t } = useTranslation();
  const { me, reload: reloadMe } = useMe();
  const admin = me.status === 'ready' && me.data.capabilities.includes('team.manage');
  const { team, reload, apply } = useTeam(admin);
  const waiting = me.status === 'loading' || (admin && team.status === 'loading');
  const slow = useDelayedFlag(waiting);

  const refresh = () => {
    reloadMe();
    if (admin) reload();
  };

  return (
    <div className="space-y-6" data-testid="page-team">
      <PageHeader
        actions={<RefreshButton busy={waiting} label={t('team:refresh')} onClick={refresh} />}
        description={t('team:subtitle')}
        title={t('team:title')}
      />
      {me.status === 'error' ? (
        <LoadFailed message={me.message} onRetry={reloadMe} />
      ) : me.status === 'loading' ? (
        slow ? (
          <Loading />
        ) : null
      ) : (
        <>
          {me.data.setup.rulesEditingClosed ? (
            <Alert data-testid="team-bootstrap" role="note">
              <Info aria-hidden className="h-4 w-4" />
              <AlertTitle>{t('team:bootstrap.title')}</AlertTitle>
              <AlertDescription>{t('team:bootstrap.body')}</AlertDescription>
            </Alert>
          ) : null}
          {!admin ? (
            <ReadOnly me={me.data} />
          ) : team.status === 'error' ? (
            <LoadFailed message={team.message} onRetry={reload} />
          ) : team.status === 'loading' ? (
            slow ? (
              <Loading />
            ) : null
          ) : (
            <Administration data={team.data} me={me.data} reloadMe={reloadMe} onData={apply} onReload={reload} />
          )}
          <RoleMatrix />
        </>
      )}
    </div>
  );
}
