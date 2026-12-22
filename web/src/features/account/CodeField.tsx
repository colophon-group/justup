// The field for a one-time code from an email. It keeps only digits, so a code
// pasted with spaces works. It takes focus when it appears, when its dialog
// returns and after every answer, so a refused code can be corrected at once.
import { useEffect, useRef } from 'react';
import { useDialogSuspended } from '../../shared/Dialog.tsx';

interface CodeFieldProps {
  id: string; label: string; value: string; open: boolean; busy: boolean; refused: boolean;
  /** The ids of the text that explains the field and of its status line. */
  describedBy: string;
  onChange: (code: string) => void;
}

export function CodeField({ id, label, describedBy, value, open, busy, refused, onChange }: CodeFieldProps) {
  const input = useRef<HTMLInputElement>(null);
  const suspended = useDialogSuspended();
  useEffect(() => { if (open && !suspended && !busy) input.current?.focus(); }, [open, suspended, busy]);
  return <><label htmlFor={id}>{label}</label><input ref={input} id={id} name="code" inputMode="numeric" autoComplete="one-time-code" aria-describedby={describedBy} aria-invalid={refused}
    required pattern="[0-9]{8}" readOnly={busy} value={value} onChange={event => onChange(event.target.value.replace(/\D/gu, '').slice(0, 8))} /></>;
}
