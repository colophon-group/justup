// Public Hiring Wire protocol fixtures shared by decoder and browser contracts, never product assets.
const period = {
  id: '2026-10-26', title: 'Hiring Wire',
  period: { start: '2026-10-19T00:00:00.000Z', end: '2026-10-26T00:00:00.000Z', previousStart: '2026-10-12T00:00:00.000Z' },
  snapshotAt: '2026-10-26T00:00:00.000Z', publishedAt: '2026-10-26T08:00:00.000Z', expiresAt: '2026-11-02T00:00:00.000Z',
  methodology: 'Distinct newly observed listings on comparable career pages, not hires.',
};

/** An edition as the server publishes it today: a generated English sentence, no editorial phrase, no daily series. */
export function serverWireEdition() {
  return { state: 'published', edition: { ...structuredClone(period), items: [
    { company: { id: 'library', name: 'Test Library', url: 'https://example.com/' }, headline: 'Test Library: newly observed listings rose from 4 to 6', activity: { current: 6, previous: 4, change: 2, percentageChange: 50 }, scope: 'Comparable career pages' },
    { company: { id: 'studio', name: 'Test Studio', url: 'https://example.org/' }, headline: 'Test Studio: 3 newly observed listings, after zero the previous week', activity: { current: 3, previous: 0, change: 3, percentageChange: null }, scope: 'Comparable career pages' },
  ] } };
}

/** An edition with the editorial phrase in every interface language and the seven daily counts of the current week. */
export function editorialWireEdition() {
  return { state: 'published', edition: { ...structuredClone(period), items: [
    { company: { id: 'goodlight', name: 'Goodlight', url: 'https://example.com/' }, headline: 'Goodlight: newly observed listings rose from 23 to 31',
      headlines: { en: 'Listing activity picks up', de: 'Stellenaktivität nimmt zu', fr: 'Les annonces accélèrent', it: 'L’attività degli annunci accelera', es: 'Aumentan las nuevas ofertas' },
      activity: { current: 31, previous: 23, change: 8, percentageChange: 34.8, daily: [3, 4, 3, 5, 4, 6, 6] }, scope: 'Comparable career pages' },
    { company: { id: 'fieldwork', name: 'Fieldwork', url: 'https://example.org/' }, headline: 'Fieldwork: newly observed listings fell from 24 to 18',
      headlines: { en: 'A quieter week at the source', de: 'Ruhigere Woche an der Quelle', fr: 'Une semaine plus calme à la source', it: 'Una settimana più tranquilla alla fonte', es: 'Una semana más tranquila en origen' },
      activity: { current: 18, previous: 24, change: -6, percentageChange: -25, daily: [4, 3, 3, 2, 2, 2, 2] }, scope: 'Comparable career pages' },
    { company: { id: 'still', name: 'Still', url: 'https://example.net/' }, headline: 'Still: newly observed listings held at 16',
      headlines: { en: 'New listings hold steady', de: 'Neue Stellen bleiben stabil', fr: 'Les nouvelles annonces restent stables', it: 'I nuovi annunci restano stabili', es: 'Las nuevas ofertas se mantienen' },
      activity: { current: 16, previous: 16, change: 0, percentageChange: 0, daily: [2, 3, 2, 2, 3, 2, 2] }, scope: 'Comparable career pages' },
  ] } };
}
