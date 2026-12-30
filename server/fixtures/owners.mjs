// Shared test helper for inserting invented owners and accounts without bypassing foreign keys.

/** Ensures one or more owner IDs exist in justup_owners. */
export function ensureOwner(db, ...ids) {
  const insert = db.prepare('INSERT OR IGNORE INTO justup_owners (id) VALUES (?)');
  for (const id of ids) insert.run(id);
}

/** Ensures an owner row and an auth_accounts row exist for a test account. */
export function ensureAccount(db, id, email = `${id}@example.test`, createdAt = 1) {
  ensureOwner(db, id);
  db.prepare('INSERT OR IGNORE INTO auth_accounts (id, email, created_at) VALUES (?, ?, ?)').run(id, email, createdAt);
}
