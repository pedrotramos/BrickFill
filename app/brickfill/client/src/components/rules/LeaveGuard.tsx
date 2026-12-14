import { useEffect } from 'react';
import { useBlocker } from 'react-router';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';

/** Asks before a navigation (or a tab close) throws away unsaved rule changes. */
export function LeaveGuard({ when }: { when: boolean }) {
  const { t } = useTranslation();
  // switching section keeps the same screen (and its draft), so only a change of path (another category, another page) asks
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => when && currentLocation.pathname !== nextLocation.pathname
  );
  useEffect(() => {
    if (!when) return undefined;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [when]);
  return (
    <AlertDialog open={blocker.state === 'blocked'}>
      <AlertDialogContent data-testid="rules-leave-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{t('rules:leave.title')}</AlertDialogTitle>
          <AlertDialogDescription>{t('rules:leave.description')}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => blocker.reset?.()}>{t('rules:leave.stay')}</AlertDialogCancel>
          <AlertDialogAction onClick={() => blocker.proceed?.()}>{t('rules:leave.leave')}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
