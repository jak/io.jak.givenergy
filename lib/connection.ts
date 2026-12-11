/**
 * One connection outage at a time, for the connection lost/restored flow cards: the first 'lost'
 * starts an outage (and fires the card), 'reconnected' ends it with how long it lasted.
 */
export class OutageTracker {
  private since: number | null = null;

  /** Record a lost connection at `now`; true only for the first of an outage. */
  lost(now: number): boolean {
    if (this.since !== null) return false;
    this.since = now;
    return true;
  }

  /** End the outage at `now`: its length in minutes to one decimal, or null if none was recorded. */
  restored(now: number): number | null {
    if (this.since === null) return null;
    const minutes = Math.round((now - this.since) / 6_000) / 10;
    this.since = null;
    return minutes;
  }
}
