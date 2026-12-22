// Tells when a failure comes from a page and a service of different releases.
// Read when changing what an open page does after a deployment or a rollback.
const COMMIT = /^[a-f0-9]{40}$/;
const CHECK_INTERVAL_MS = 60_000;

/** The commit of the site as it is served now. A page can only get that one by reloading. */
async function servedCommit(): Promise<string | null> {
  const response = await fetch('/__release/version', { cache: 'no-store' });
  const release: unknown = response.ok ? await response.json() : null;
  return release !== null && typeof release === 'object' && 'sourceSha' in release && typeof release.sourceSha === 'string' ? release.sourceSha : null;
}
export class ReleaseWatch {
  /** A reload brings another release and something failed with this one. */
  outdated = false;
  private service: string | null = null;
  private failing = false;
  private checkedAt = -Infinity;
  private readonly listeners = new Set<() => void>();
  private readonly page: string | null;
  private readonly served: () => Promise<string | null>;
  private readonly now: () => number;
  constructor(page: string | null, served = servedCommit, now = Date.now) { this.page = page; this.served = served; this.now = now; }
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  /** Every answer of the service names its commit. */
  answered(commit: string | null): void {
    if (commit !== null && COMMIT.test(commit)) this.service = commit;
    if (this.failing) void this.consider();
  }
  /** An answer of this commit could not be read. From the page's own release that is a fault no reload repairs. */
  unreadable(commit: string | null): void {
    if (commit === null || !COMMIT.test(commit) || commit === this.page) return;
    this.failing = true; this.answered(commit);
  }
  /** Load a file the page asks for on first use. A new release may have removed it. */
  async load<T>(file: () => Promise<T>): Promise<T> {
    try { return await file(); }
    catch (error) { this.failing = true; void this.consider(); throw error; }
  }
  // While only the service has changed, a reload returns the same page. The next answer looks again.
  private async consider(): Promise<void> {
    if (this.outdated || this.page === null || this.service === null || this.service === this.page || this.now() - this.checkedAt < CHECK_INTERVAL_MS) return;
    this.checkedAt = this.now();
    const commit = await this.served().catch(() => null);
    if (commit === null || !COMMIT.test(commit) || commit === this.page || this.outdated) return;
    this.outdated = true;
    for (const listener of this.listeners) listener();
  }
}
/** The page's own commit is in its document. A local page has none and never offers a reload. */
export const release = new ReleaseWatch(globalThis.document?.querySelector('meta[name="justup-source"]')?.getAttribute('content') ?? null);
