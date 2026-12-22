// Capture before feed reconciliation and compensate before paint, without replacing nodes.
import { useCallback, useLayoutEffect, useRef } from 'react';
const onScreen = (element: Element) => { const box = element.getBoundingClientRect(); return box.top < innerHeight && box.bottom > 0; };
export function useReadingAnchor() {
  const held = useRef<{ element: HTMLElement; top: number }[]>([]);
  const capture = useCallback(() => {
    held.current = [];
    const feed = document.querySelector('#feed'), focused = document.activeElement;
    if (!feed || document.querySelector('dialog[open]')) return;
    // A control above the rows keeps its place while it is on the screen. Scrolling does not move
    // the focus, so one that has left the screen says nothing about what is being read.
    const above = focused && !focused.contains(feed) && Boolean(focused.compareDocumentPosition(feed) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (above && onScreen(focused)) return;
    // Without a focused or selected row, the results are read once they reach the viewport top.
    const selection = document.getSelection()?.anchorNode;
    if (!feed.contains(focused) && !(selection && feed.contains(selection)) && (document.querySelector('#search-results')?.getBoundingClientRect().top ?? Infinity) > 0) return;
    const rows = [...feed.querySelectorAll<HTMLElement>('[data-job]')];
    held.current = rows.filter(onScreen)
      .map(element => ({ element, top: element.getBoundingClientRect().top }));
  }, []);
  useLayoutEffect(() => {
    const previous = held.current.find(anchor => anchor.element.isConnected); held.current = [];
    if (previous) {
      const difference = previous.element.getBoundingClientRect().top - previous.top;
      if (difference) window.scrollBy({ top: difference, behavior: 'instant' });
    }
  });
  return capture;
}
