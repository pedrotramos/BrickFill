import { Link } from 'react-router';
import { Button } from '@databricks/appkit-ui/react';
import { Construction } from 'lucide-react';
import { useTranslation } from '../i18n/react';

/** Stand-in for a 1.0 screen whose owner task has not landed yet (ui-spec §10): says so, and offers the catalog. */
export function PlaceholderPage({ titleKey, testId }: { titleKey: string; testId: string }) {
  const { t } = useTranslation();
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col items-start gap-4 py-10" data-testid={testId}>
      <span className="flex h-10 w-10 items-center justify-center rounded-md bg-secondary text-muted-foreground">
        <Construction aria-hidden className="h-5 w-5" />
      </span>
      <div className="space-y-1">
        <h1 className="text-[1.375rem] leading-7 font-semibold">{t(titleKey)}</h1>
        <p className="font-medium">{t('common:placeholder.title')}</p>
        <p className="max-w-xl text-sm text-muted-foreground">{t('common:placeholder.description')}</p>
      </div>
      <Button asChild variant="outline">
        <Link to="/catalog">{t('common:placeholder.catalog')}</Link>
      </Button>
    </div>
  );
}
