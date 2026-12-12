import { useState } from 'react';
import { Link } from 'react-router';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from '@databricks/appkit-ui/react';
import { FlaskConical } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { errorText } from '../../lib/api-errors';
import { planRuleTest, RuleTestUnavailable, runRuleTest, type RuleTestPlan } from '../../lib/rules-api';

const DEFAULT_COUNT = 20;
const MAX_COUNT = 50;

/**
 * "Test before saving" (Clay-style, ui-spec §4.9): runs the draft on N products. Spending credits is never one click:
 * the confirmation shows the count and the cost range first. Optional and separate from Save, which it never blocks.
 */
export function RuleTest({
  categoryId,
  overrides,
  hasChanges,
  allowed,
}: {
  categoryId: string;
  overrides: Record<string, unknown>;
  hasChanges: boolean;
  allowed: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [count, setCount] = useState(DEFAULT_COUNT);
  const [plan, setPlan] = useState<RuleTestPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const number = new Intl.NumberFormat(i18n.resolvedLanguage ?? 'en');
  const n = Math.min(MAX_COUNT, Math.max(1, Math.floor(count) || 1));

  const estimate = async () => {
    setBusy(true);
    setError(null);
    setStarted(false);
    try {
      setPlan(await planRuleTest(categoryId, { n, overrides }));
    } catch (caught) {
      if (caught instanceof RuleTestUnavailable) setUnavailable(true);
      else setError(errorText(caught, 'errors:RULES_TEST_FAILED'));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    setBusy(true);
    try {
      await runRuleTest(categoryId, { n, overrides });
      setStarted(true);
      setPlan(null);
    } catch (caught) {
      setError(errorText(caught, 'errors:RULES_TEST_FAILED'));
      setPlan(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card data-testid="rules-test">
      <CardHeader>
        <CardTitle aria-level={2} className="flex items-center gap-2 text-base" role="heading">
          <FlaskConical aria-hidden className="h-4 w-4 text-muted-foreground" />
          {t('rules:test.title')}
        </CardTitle>
        <CardDescription>{t('rules:test.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="rules-test-count">{t('rules:test.count')}</Label>
            <Input
              className="w-24 tabular-nums"
              disabled={!allowed || unavailable}
              id="rules-test-count"
              inputMode="numeric"
              max={MAX_COUNT}
              min={1}
              type="number"
              value={String(count)}
              onChange={(event) => setCount(Number(event.target.value))}
            />
          </div>
          <Button
            data-testid="rules-test-run"
            disabled={!allowed || !hasChanges || busy || unavailable}
            type="button"
            variant="outline"
            onClick={() => void estimate()}
          >
            {busy && !plan ? t('rules:test.planning') : t('rules:test.run')}
          </Button>
        </div>
        {!hasChanges && !unavailable ? (
          <p className="text-xs text-muted-foreground">{t('rules:test.noChanges')}</p>
        ) : null}
        {unavailable ? (
          <p className="text-sm text-muted-foreground" data-testid="rules-test-unavailable" role="status">
            {t('rules:test.unavailable')}
          </p>
        ) : null}
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        {started ? (
          <p className="text-sm" role="status">
            {t('rules:test.started')}{' '}
            <Link className="font-medium underline underline-offset-2" to="/runs">
              {t('common:nav.runs')}
            </Link>
          </p>
        ) : null}
      </CardContent>
      <AlertDialog open={plan !== null} onOpenChange={(open) => (open ? undefined : setPlan(null))}>
        <AlertDialogContent data-testid="rules-test-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('rules:test.confirmTitle', { count: plan?.willRun ?? n })}</AlertDialogTitle>
            <AlertDialogDescription>{t('rules:test.confirmDescription')}</AlertDialogDescription>
          </AlertDialogHeader>
          <p className="text-sm font-medium tabular-nums">
            {plan?.creditsMin !== null && plan?.creditsMax !== null && plan
              ? t('rules:test.estimate', {
                  min: number.format(plan.creditsMin ?? 0),
                  max: number.format(plan.creditsMax ?? 0),
                })
              : t('rules:test.estimateUnknown')}
          </p>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{t('rules:test.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(event) => {
                event.preventDefault();
                void run();
              }}
            >
              {t('rules:test.confirm', { count: plan?.willRun ?? n })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
