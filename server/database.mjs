// The one place that opens the application database, for services and commands alike.
import { DatabaseSync } from 'node:sqlite';

export function connectDatabase(path, { readOnly = false } = {}) {
  const db = new DatabaseSync(path, { readOnly, timeout: 5000 });
  // Overwrites deleted rows with zeros. The setting belongs to the connection, so each one needs it.
  try { db.exec('PRAGMA secure_delete = ON'); return db; } catch (error) { db.close(); throw error; }
}
