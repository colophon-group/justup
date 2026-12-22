// Public Hiring Wire protocol fixtures shared by decoder and browser contracts, never product assets.
const period = {
  id: '2026-10-26', title: 'Hiring Wire',
  period: { start: '2026-10-19T00:00:00.000Z', end: '2026-10-26T00:00:00.000Z', previousStart: '2026-10-12T00:00:00.000Z' },
  snapshotAt: '2026-10-26T00:00:00.000Z', publishedAt: '2026-10-26T08:00:00.000Z', expiresAt: '2026-11-09T00:00:00.000Z',
  methodology: 'Distinct newly observed listings on comparable career pages, not hires.',
};

/** Two stories: a busier week, and first listings after a week with none. */
export function wireEdition() {
  return { state: 'published', edition: { ...structuredClone(period), items: [
    { company: { id: 'library', name: 'Test Library', url: 'https://example.com/' }, headlines: { en: 'More roles on the board', de: 'Mehr neue Stellen', fr: 'Davantage de nouveaux postes', it: 'Più nuove posizioni', es: 'Más puestos nuevos' }, activity: { current: 6, previous: 4, change: 2, percentageChange: 50, daily: [1, 0, 1, 1, 2, 0, 1] }, scope: 'Comparable career pages' },
    { company: { id: 'studio', name: 'Test Studio', url: 'https://example.org/' }, headlines: { en: 'New listings after a quiet week', de: 'Neue Stellen nach ruhiger Woche', fr: 'De nouvelles annonces après une semaine calme', it: 'Nuovi annunci dopo una settimana tranquilla', es: 'Nuevas ofertas tras una semana tranquila' }, activity: { current: 3, previous: 0, change: 3, percentageChange: null, daily: [0, 3, 0, 0, 0, 0, 0] }, scope: 'Comparable career pages' },
  ] } };
}

/** Three stories: a week above, below and level with the one before. */
export function variedWireEdition() {
  return { state: 'published', edition: { ...structuredClone(period), items: [
    { company: { id: 'goodlight', name: 'Goodlight', url: 'https://example.com/' },
      headlines: { en: 'Listing activity picks up', de: 'Stellenaktivität nimmt zu', fr: 'Les annonces accélèrent', it: 'L’attività degli annunci accelera', es: 'Aumentan las nuevas ofertas' },
      activity: { current: 31, previous: 23, change: 8, percentageChange: 34.8, daily: [3, 4, 3, 5, 4, 6, 6] }, scope: 'Comparable career pages' },
    { company: { id: 'fieldwork', name: 'Fieldwork', url: 'https://example.org/' },
      headlines: { en: 'A quieter week at the source', de: 'Ruhigere Woche an der Quelle', fr: 'Une semaine plus calme à la source', it: 'Una settimana più tranquilla alla fonte', es: 'Una semana más tranquila en origen' },
      activity: { current: 18, previous: 24, change: -6, percentageChange: -25, daily: [4, 3, 3, 2, 2, 2, 2] }, scope: 'Comparable career pages' },
    { company: { id: 'still', name: 'Still', url: 'https://example.net/' },
      headlines: { en: 'New listings hold steady', de: 'Neue Stellen bleiben stabil', fr: 'Les nouvelles annonces restent stables', it: 'I nuovi annunci restano stabili', es: 'Las nuevas ofertas se mantienen' },
      activity: { current: 16, previous: 16, change: 0, percentageChange: 0, daily: [2, 3, 2, 2, 3, 2, 2] }, scope: 'Comparable career pages' },
  ] } };
}
