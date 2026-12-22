// What Jobseek's public posting index sends, field by field. The ingest requests exactly these
// fields and checks every hit against them. server/fixtures/source-documents.json has examples.
const isString = (value) => typeof value === 'string';
const isBoolean = (value) => typeof value === 'boolean';
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const list = (item) => (value) => Array.isArray(value) && value.every(item);

const always = (type) => ({ type, always: true });
// Left out of a document, or null, when unknown.
const optional = (type) => ({ type, always: false });

export const SOURCE_CONTRACT = Object.freeze({
  id: always(isString), company_id: always(isString), company_name: always(isString), company_slug: always(isString),
  title: always(isString),
  // The index leaves out an unknown address. A posting without one cannot be opened, so here it is malformed.
  source_url: always(isString),
  is_active: always(isBoolean), has_content: always(isBoolean), tdm_reserved: always(isBoolean),
  // Unix seconds.
  first_seen_at: always(Number.isInteger), last_seen_at: optional(Number.isInteger),
  // `["_none"]` when unknown.
  locales: always(list(isString)),
  // Four parallel lists, one entry per place.
  location_direct_ids: always(list(Number.isInteger)), location_names: always(list(isString)),
  location_types: always(list(isString)), location_geo_types: always(list(isString)),
  // Empty when unknown.
  employment_type: always(isString),
  seniority_id: optional(Number.isInteger), seniority_name: optional(isString),
  // Whole units a year or month, cents an hour.
  salary_min: optional(Number.isInteger), salary_max: optional(Number.isInteger),
  salary_currency: optional(isString), salary_period: optional(isString),
  occupation_id: optional(Number.isInteger), occupation_name: optional(isString),
  // -1 when unknown; a maximum of 99 is open-ended.
  experience_min_years: always(isNumber), experience_max_years: always(isNumber),
});
export const SOURCE_FIELDS = Object.freeze(Object.keys(SOURCE_CONTRACT));
export const OPTIONAL_FIELDS = Object.freeze(SOURCE_FIELDS.filter((field) => !SOURCE_CONTRACT[field].always));
const LOCATION_FIELDS = ['location_direct_ids', 'location_names', 'location_types', 'location_geo_types'];

// Whether a document has a value for a field. A field that is always sent carries whatever it holds, null too.
export const carries = (document, field) => Object.hasOwn(document, field) && (SOURCE_CONTRACT[field].always || document[field] !== null);

// The fields of a document that break the contract, as [field, 'missing' | 'type' | 'length'] pairs.
export function contractProblems(document) {
  const problems = [];
  for (const field of SOURCE_FIELDS) {
    const { type, always: required } = SOURCE_CONTRACT[field];
    if (!carries(document, field)) { if (required) problems.push([field, 'missing']); }
    else if (!type(document[field])) problems.push([field, 'type']);
  }
  if (!problems.length) {
    for (const field of LOCATION_FIELDS) if (document[field].length !== document.location_direct_ids.length) problems.push([field, 'length']);
  }
  return problems;
}
