// The field for a one-time code from an email. It takes focus when it appears
// or its dialog returns, and keeps only digits, so a code pasted with spaces works.
import { useEffect, useRef } from 'react';
import { useDialogSuspended } from '../../shared/Dialog.tsx';

interface CodeFieldProps { id: string; label: string; describedBy: string; value: string; disabled: boolean; onChange: (code: string) => void }

export function CodeField({ id, label, describedBy, value, disabled, onChange }: CodeFieldProps) {
  const input = useRef<HTMLInputElement>(null);
  const suspended = useDialogSuspended();
  useEffect(() => { if (!suspended) input.current?.focus(); }, [suspended]);
  return <><label htmlFor={id}>{label}</label><input ref={input} id={id} name="code" inputMode="numeric" autoComplete="one-time-code" aria-describedby={describedBy}
    required pattern="[0-9]{8}" disabled={disabled} value={value} onChange={event => onChange(event.target.value.replace(/\D/gu, '').slice(0, 8))} /></>;
}
