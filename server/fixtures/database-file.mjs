// The one place where a test asks for a database file: it is made when it is missing.
// A path of ':memory:' needs none. In shared storage the deletion journal lies in the directory `journal` beside it.
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createDatabase } from '../create-database.mjs';

export function databaseFile(path, options = {}) {
  if (path !== ':memory:' && !existsSync(path)) {
    const journal = join(dirname(path), 'journal');
    if (options.sharedState) mkdirSync(journal, { recursive: true });
    createDatabase(path, { ...options, ...options.sharedState && { deletionJournalPath: join(journal, 'deletion-journal.jsonl') } });
  }
  return path;
}
