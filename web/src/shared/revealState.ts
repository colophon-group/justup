// Which rows of a list are shown. Only rows below the last shown one wait for their turn.
/** The shown rows among `keys`, in list order: one that sorts above a shown row is shown with it. Unchanged sets keep their identity. */
export function shownRows(admitted: ReadonlySet<string>, keys: readonly string[], immediate?: ReadonlySet<string>): ReadonlySet<string> {
  let end = keys.length;
  while (end > 0 && !admitted.has(keys[end - 1]!) && !immediate?.has(keys[end - 1]!)) end--;
  const shown = keys.slice(0, end);
  return shown.length === admitted.size && shown.every(key => admitted.has(key)) ? admitted : new Set(shown);
}
