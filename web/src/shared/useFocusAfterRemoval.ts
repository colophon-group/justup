// Pressing some controls removes them: the action is done, or a loading text takes their place. The focus would then
// be on nothing, and a screen reader silent. It moves to a neighbour that the caller names.
import { useCallback, useLayoutEffect, useRef, type SyntheticEvent } from "react";

type Target = () => HTMLElement | null | undefined;

export const shown = (element: Element) => element.getClientRects().length > 0;
/** Focuses the target unless the focus is already on something visible. Returns whether the focus is now settled. */
export function focusWhenLost(target: Target): boolean {
  const active = document.activeElement;
  if (active && active !== document.body && shown(active)) return true;
  const element = target();
  element?.focus();
  return !!element && document.activeElement === element;
}
/** Call the result when a control is pressed, in the component that renders it. A disabled target is tried again on later renders. */
export function useFocusAfterRemoval(): (event: SyntheticEvent, target: Target) => void {
  const pressed = useRef<{ control: Element; target: Target } | null>(null);
  useLayoutEffect(() => {
    if (!pressed.current || shown(pressed.current.control)) return;
    if (focusWhenLost(pressed.current.target)) pressed.current = null;
  });
  return useCallback((event, target) => { pressed.current = { control: event.currentTarget, target }; }, []);
}
