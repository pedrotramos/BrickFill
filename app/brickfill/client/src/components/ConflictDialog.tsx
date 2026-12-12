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
} from '@databricks/appkit-ui/react';
import { useTranslation } from '../i18n/react';
import type { ConflictInfo } from '../lib/api/client';

function formatAt(at: string | null, language: string): string | null {
  if (!at) return null;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' }).format(date);
}

/**
 * What changed, one row per field. Long values (a list of ids, a sentence) wrap inside the dialog instead of pushing it
 * wider than the screen.
 */
export function ConflictChangesTable({ changes }: { changes: ConflictInfo['changes'] }) {
  const { t } = useTranslation();
  const empty = t('common:conflict.empty');
  return (
    <table className="w-full table-fixed text-sm" data-testid="conflict-changes">
      <caption className="mb-1 text-left text-xs font-medium text-muted-foreground">
        {t('common:conflict.changes')}
      </caption>
      <thead className="sr-only">
        <tr>
          <th scope="col">{t('common:conflict.field')}</th>
          <th scope="col">{t('common:conflict.before')}</th>
          <th scope="col">{t('common:conflict.theirs')}</th>
        </tr>
      </thead>
      <tbody>
        {changes.map((change, index) => (
          <tr className="border-t align-top" key={`${change.field ?? ''}-${index}`}>
            <th className="w-1/4 py-1.5 pr-3 text-left font-medium [overflow-wrap:anywhere]" scope="row">
              {change.label ?? change.field ?? '—'}
            </th>
            <td className="py-1.5 pr-3 text-muted-foreground line-through [overflow-wrap:anywhere]">
              {change.before ?? empty}
            </td>
            <td className="py-1.5 [overflow-wrap:anywhere]">{change.after ?? empty}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * A save refused because someone saved first (409, ui-spec §4.12): who, when, what changed, and the choice. The
 * draft stays in the draft store whatever happens here; only "Use theirs" lets the caller drop it. Closing the
 * dialog (Esc, outside click) changes nothing.
 */
export function ConflictDialog({
  conflict,
  onKeepMine,
  onTakeTheirs,
  onDismiss,
}: {
  conflict: ConflictInfo | null;
  onKeepMine: () => void;
  onTakeTheirs: () => void;
  onDismiss: () => void;
}) {
  const { t, i18n } = useTranslation();
  const at = formatAt(conflict?.at ?? null, i18n.resolvedLanguage ?? 'en');
  return (
    <AlertDialog open={conflict !== null} onOpenChange={(open) => (open ? undefined : onDismiss())}>
      <AlertDialogContent data-testid="conflict-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{t('common:conflict.title')}</AlertDialogTitle>
          <AlertDialogDescription>
            {conflict?.by && at
              ? t('common:conflict.description', { by: conflict.by, at })
              : t('common:conflict.descriptionUnknown')}{' '}
            {t('common:conflict.kept')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {conflict?.changes.length ? (
          <ConflictChangesTable changes={conflict.changes} />
        ) : (
          <p className="text-sm text-muted-foreground">{t('common:conflict.noChanges')}</p>
        )}
        <AlertDialogFooter>
          {/* Cancel changes nothing: the dialog closes and the typed text stays in its draft */}
          <Button data-testid="conflict-cancel" type="button" variant="ghost" onClick={onDismiss}>
            {t('common:actions.cancel')}
          </Button>
          <AlertDialogCancel data-testid="conflict-take-theirs" onClick={onTakeTheirs}>
            {t('common:conflict.takeTheirs')}
          </AlertDialogCancel>
          <AlertDialogAction data-testid="conflict-keep-mine" onClick={onKeepMine}>
            {t('common:conflict.keepMine')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
