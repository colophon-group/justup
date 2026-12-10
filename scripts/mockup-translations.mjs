// Writes web/src/i18n/mockup-translations.json from the approved design's i18n.js: its translation rows
// ([en, de, fr, es]) in their original order, and the size and SHA-256 of the file they came from.
// Usage: node scripts/mockup-translations.mjs <i18n.js>
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const [sourcePath] = process.argv.slice(2);
if (!sourcePath) throw new Error('Usage: node scripts/mockup-translations.mjs <i18n.js>');
const output = fileURLToPath(new URL('../web/src/i18n/mockup-translations.json', import.meta.url));

const source = readFileSync(sourcePath);
const text = source.toString('utf8');
const start = text.indexOf('const rows=[');
const end = text.indexOf('];\n', start);
if (start < 0 || end < 0) throw new Error(`No "const rows=[...];" table in ${sourcePath}`);
// The table is a plain array literal. Only that literal is evaluated, in a context with no globals.
const rows = vm.runInNewContext(text.slice(start + 'const rows='.length, end + 1), Object.create(null), { timeout: 1000 });
if (!Array.isArray(rows) || !rows.every(row => Array.isArray(row) && row.length === 4 && row.every(value => typeof value === 'string')))
  throw new Error('Every row must be four strings: en, de, fr, es');

const header = { file: 'i18n.js', bytes: source.length, sha256: createHash('sha256').update(source).digest('hex') };
const body = rows.map(row => JSON.stringify(row)).join(',\n');
writeFileSync(output, `{"source":${JSON.stringify(header)},"columns":["en","de","fr","es"],"rows":[\n${body}\n]}\n`);
console.log(`${rows.length} rows -> ${output}`);
