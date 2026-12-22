import { createContext, useContext, useLayoutEffect, useRef } from "react";
import type { ReactNode, RefObject } from "react";

// Suspension removes the native modal layer while preserving the caller's dialog intent.
export const DialogSuspension = createContext(false);
export const useDialogSuspended = () => useContext(DialogSuspension);

interface Props {
  open: boolean;
  /** The reader asks to close, or, when `closed` is true, the browser already has: a second Escape cannot be refused. */
  onClose: (closed: boolean) => void;
  labelledBy: string;
  describedBy?: string;
  id?: string;
  /** Has the focus when the dialog opens, instead of its first control. React's `autoFocus` acts while the dialog is still closed. */
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}
export function Dialog({
  open,
  onClose,
  labelledBy,
  describedBy,
  id,
  initialFocus,
  children,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const suspended = useDialogSuspended();
  const programmaticCloses = useRef(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (open && !suspended && !node.open) { node.showModal(); initialFocus?.current?.focus(); }
    if ((!open || suspended) && node.open) { programmaticCloses.current++; node.close(); }
  }, [open, suspended, initialFocus]);
  useLayoutEffect(() => {
    const node = ref.current;
    return () => {
      if (node?.open) { programmaticCloses.current++; node.close(); }
    };
  }, []);
  return (
    <dialog
      ref={ref}
      id={id}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      onCancel={(event) => {
        event.preventDefault();
        if (!suspended) onClose(false);
      }}
      onClose={() => {
        if (programmaticCloses.current) { programmaticCloses.current--; return; }
        if (open && !suspended && !ref.current?.open) onClose(true);
      }}
      onClick={(event) => {
        if (suspended || event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < box.left ||
          event.clientX > box.right ||
          event.clientY < box.top ||
          event.clientY > box.bottom
        )
          onClose(false);
      }}
    >
      {children}
    </dialog>
  );
}
