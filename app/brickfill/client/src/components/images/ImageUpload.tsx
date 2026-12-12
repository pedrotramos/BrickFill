import { useEffect, useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { Button } from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';
import { uploadProblem } from '../../lib/images';
import { TOUCH_BUTTON } from './touch';

/**
 * Attach pictures of your own: choose, drop or paste. The same limits as evidence files are checked here for a quick
 * answer and again by the server, which re-normalizes every upload like a scraped image. Pasting works anywhere on the
 * Images step except inside a field.
 */
export function ImageUpload({
  canAct,
  onUpload,
  compact = false,
}: {
  canAct: boolean;
  onUpload: (files: File[]) => Promise<{ name: string; message: string }[]>;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [notes, setNotes] = useState<{ kind: 'ok' | 'error'; text: string }[]>([]);
  const [sending, setSending] = useState<string | null>(null);
  const [over, setOver] = useState(false);

  const send = async (files: File[]) => {
    if (!canAct || files.length === 0) return;
    const next: { kind: 'ok' | 'error'; text: string }[] = [];
    const accepted: File[] = [];
    for (const file of files) {
      const problem = uploadProblem(file);
      if (problem === 'TYPE') next.push({ kind: 'error', text: t('images:upload.wrongType', { name: file.name }) });
      else if (problem === 'SIZE') next.push({ kind: 'error', text: t('images:upload.tooBig', { name: file.name }) });
      else accepted.push(file);
    }
    setNotes(next);
    if (accepted.length) {
      setSending(accepted[0]!.name);
      const failed = await onUpload(accepted);
      setSending(null);
      const failedNames = new Set(failed.map((item) => item.name));
      setNotes([
        ...next,
        ...failed.map((item) => ({
          kind: 'error' as const,
          text: `${t('images:upload.failed', { name: item.name })} ${item.message}`,
        })),
        ...accepted
          .filter((file) => !failedNames.has(file.name))
          .map((file) => ({ kind: 'ok' as const, text: t('images:upload.sent', { name: file.name }) })),
      ]);
    }
  };
  const sendRef = useRef(send);
  useEffect(() => {
    sendRef.current = send;
  });

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith('image/'));
      if (files.length) {
        event.preventDefault();
        void sendRef.current(files);
      }
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, []);

  return (
    <div
      className={`rounded-xl border border-dashed p-3 text-sm ${over ? 'border-primary bg-primary/5' : ''}`}
      data-testid="image-upload"
      onDragLeave={() => setOver(false)}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault();
          setOver(true);
        }
      }}
      onDrop={(event) => {
        setOver(false);
        if (event.dataTransfer.files.length) {
          event.preventDefault();
          void send(Array.from(event.dataTransfer.files));
        }
      }}
    >
      <div className={`flex flex-wrap items-center gap-3 ${compact ? '' : 'justify-between'}`}>
        <div className="min-w-0 flex-1 basis-48">
          <p className="font-medium">{t('images:upload.drop')}</p>
          <p className="text-xs text-muted-foreground">
            {canAct ? t('images:upload.hint') : t('images:upload.noRole')}
          </p>
        </div>
        <Button
          className={TOUCH_BUTTON}
          data-testid="image-upload-choose"
          disabled={!canAct || sending !== null}
          size="sm"
          type="button"
          variant="outline"
          onClick={() => input.current?.click()}
        >
          <Upload aria-hidden />
          {t('images:upload.action')}
        </Button>
        <input
          accept="image/png,image/jpeg,image/webp"
          aria-label={t('images:upload.choose')}
          className="hidden"
          data-testid="image-upload-input"
          multiple
          ref={input}
          tabIndex={-1}
          type="file"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = '';
            void send(files);
          }}
        />
      </div>
      <div aria-live="polite" className="mt-2 space-y-1 empty:hidden" data-testid="image-upload-notes" role="status">
        {sending ? (
          <p className="text-xs text-muted-foreground">{t('images:upload.sending', { name: sending })}</p>
        ) : null}
        {notes.map((note, index) => (
          <p
            className={`text-xs ${note.kind === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}
            key={`${note.text}-${index}`}
          >
            {note.text}
          </p>
        ))}
      </div>
    </div>
  );
}
