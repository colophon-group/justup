// The one place where a test asks for a database file: it is made when it is missing.
// A path of ':memory:' needs none.
import { existsSync } from 'node:fs';
import { createDatabase } from '../create-database.mjs';

export function databaseFile(path, options) {
  if (path !== ':memory:' && !existsSync(path)) createDatabase(path, options);
  return path;
}
