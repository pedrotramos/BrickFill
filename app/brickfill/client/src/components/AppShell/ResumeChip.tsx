import { Link } from 'react-router';
import { Play } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import type { Resume } from './shell-status';

/** "Resume · JBL Tune 510BT · 4 of 48" (Zeigarnik): back to the product in progress. Hidden when nothing is. */
export function ResumeChip({ resume, onNavigate }: { resume: Resume | null; onNavigate?: () => void }) {
  const { t } = useTranslation();
  if (!resume) return null;
  const title = resume.title?.trim() || resume.ean;
  return (
    // The visible text is the accessible name (WCAG 2.5.3: a speech-input user says what they see); the position in
    // words ("16 of 52") is the description, not a replacement name.
    <Link
      title={t('common:nav.resumeLabel', { title, position: resume.position, total: resume.total })}
      className="touch-min flex min-w-0 items-center gap-2 rounded-md border border-sidebar-border px-2.5 py-1.5 text-xs text-sidebar-foreground hover:bg-sidebar-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="shell-resume"
      onClick={onNavigate}
      to={`/review/${encodeURIComponent(resume.ean)}`}
    >
      <Play aria-hidden className="h-3.5 w-3.5 shrink-0" />
      <span className="font-medium">{t('common:nav.resume')}</span>
      <span className="min-w-0 truncate text-muted-foreground">{title}</span>
      <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">
        {resume.position}/{resume.total}
      </span>
    </Link>
  );
}
