// Tells when a failure comes from a page and a service of different releases.
// Read when changing what an open page does after a deployment or a rollback.
const COMMIT = /^[a-f0-9]{40}$/;
const CHECK_INTERVAL_MS = 60_000;

/** The commit of the site as it is served now. A page can only get that one by reloading. */
async function servedCommit(): Promise<string | null> {
  const response = await fetch('/__release/version', { cache: 'no-store' });
  // Read a refusal, too: an unread body keeps its request open.
  const body = await response.text(), release: unknown = response.ok ? JSON.parse(body) : null;
  return release !== null && typeof release === 'object' && 'sourceSha' in release && typeof release.sourceSha === 'string' ? release.sourceSha : null;
}
export class ReleaseWatch {
  /** A reload brings another release and something failed with this one. */
  outdated = false;
  /** The requests and files that fail now. */
  private readonly failing = new Set<string>();
  private checkedAt = -Infinity;
  private readonly listeners = new Set<() => void>();
  private readonly page: string | null;
  private readonly served: () => Promise<string | null>;
  private readonly now: () => number;
  constructor(page: string | null, served = servedCommit, now = Date.now) { this.page = page; this.served = served; this.now = now; }
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  /** The service answered, so a standing failure can be looked at again. */
  answered(): void { void this.consider(); }
  /** This commit's answer to a request could not be read, or it refused the request's form. From the page's own release that is a fault no reload repairs. */
  unreadable(commit: string | null, request: string): void {
    if (commit === null || !COMMIT.test(commit) || commit === this.page) return;
    this.failing.add(request); void this.consider();
  }
  /** The request was answered in a form this page reads. */
  read(request: string): void { this.failing.delete(request); }
  /** Load a file the page asks for on first use. A new release may have removed it. */
  async load<T>(name: string, file: () => Promise<T>): Promise<T> {
    try { const loaded = await file(); this.failing.delete(name); return loaded; }
    catch (error) { this.failing.add(name); void this.consider(); throw error; }
  }
  // A reload helps only once the site serves another page. Until then the next answer looks again.
  private async consider(): Promise<void> {
    if (this.outdated || this.page === null || !this.failing.size || this.now() - this.checkedAt < CHECK_INTERVAL_MS) return;
    this.checkedAt = this.now();
    const commit = await this.served().catch(() => null);
    if (commit === null || !COMMIT.test(commit) || commit === this.page || !this.failing.size || this.outdated) return;
    this.outdated = true;
    for (const listener of this.listeners) listener();
  }
}
/** The page's own commit is in its document. A local page has none and never offers a reload. */
export const release = new ReleaseWatch(globalThis.document?.querySelector('meta[name="justup-source"]')?.getAttribute('content') ?? null);
