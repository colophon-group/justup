// What the reader typed on the request form and has not had answered, in this page's memory only.
export interface Lead { input: string; scope: string }

/**
 * Keeps one lead apart from the form, which starts anew with every change of the session. It belongs to the account
 * it was typed under, null when nobody was signed in, and is given to no other.
 */
export class UnsentLead {
  #kept: Lead & { account: string | null } | null = null;

  write(account: string | null, lead: Lead): void {
    this.#kept = lead.input || lead.scope ? { ...lead, account } : null;
  }
  /** The lead the reader may see now. One typed signed out goes to the account that signs in; another account ends it. */
  read(account: string | null): Lead | null {
    const kept = this.#kept;
    if (!kept) return null;
    if (kept.account === null && account !== null) kept.account = account;
    if (kept.account === account) return { input: kept.input, scope: kept.scope };
    // Nobody is signed in: the account may return.
    if (account !== null) this.#kept = null;
    return null;
  }
  clear(): void { this.#kept = null; }
}
