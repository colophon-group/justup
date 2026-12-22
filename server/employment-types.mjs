/** The employment types a job can carry. The browser has a translated label for each. */
export const EMPLOYMENT_TYPES = new Set(['full_time', 'part_time', 'contract', 'temporary', 'volunteer', 'full_or_part']);
/** The other types a filter may name to find a job of this type. */
export const widerEmploymentTypes = (type) => type === 'full_or_part' ? ['full_time', 'part_time'] : [];
