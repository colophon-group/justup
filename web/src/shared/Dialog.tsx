import { createContext, useContext, useLayoutEffect, useRef } from "react";
import type { ReactNode, RefObject } from "react";
import { ReleaseNotice } from "./ReleaseNotice.tsx";
import { focusWhenLost } from "./useFocusAfterRemoval.ts";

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
  // What the reader opened the dialog with. After a suspension the browser itself no longer knows it.
  const opener = useRef<HTMLElement | null>(null);
  const returnFocus = () => { if (opener.current) focusWhenLost(() => opener.current); opener.current = null; };
  const suspended = useDialogSuspended();
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (open && !opener.current && document.activeElement instanceof HTMLElement && document.activeElement !== document.body) opener.current = document.activeElement;
    if (open && !suspended && !node.open) { node.showModal(); initialFocus?.current?.focus(); }
    if ((!open || suspended) && node.open) node.close();
    if (!open) returnFocus();
  }, [open, suspended, initialFocus]);
  useLayoutEffect(() => {
    const node = ref.current;
    return () => {
      if (node?.open) node.close();
      returnFocus();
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
        // The event arrives after the dialog has closed. A close by the page itself leaves it unwanted, suspended or open again.
        if (open && !suspended && ref.current && !ref.current.open) onClose(true);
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
      {/* An open dialog covers the page's own notice. */}
      {open ? <ReleaseNotice /> : null}
    </dialog>
  );
}
