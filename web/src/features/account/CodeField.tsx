// The field for a one-time code from an email. It takes focus when it appears
// and keeps only digits, so a code pasted with spaces works.
import { useEffect, useRef } from 'react';

interface CodeFieldProps { id: string; label: string; describedBy: string; value: string; disabled: boolean; onChange: (code: string) => void }

export function CodeField({ id, label, describedBy, value, disabled, onChange }: CodeFieldProps) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  return <><label htmlFor={id}>{label}</label><input ref={input} id={id} name="code" inputMode="numeric" autoComplete="one-time-code" aria-describedby={describedBy}
    required pattern="[0-9]{8}" disabled={disabled} value={value} onChange={event => onChange(event.target.value.replace(/\D/gu, '').slice(0, 8))} /></>;
}
