/**
 * The evidence store behind one breaker.
 *
 * This is a true sliding window over timestamps, not a bucket that resets on a
 * boundary. A resetting counter accepts up to twice the threshold without
 * tripping, as long as the failures straddle the reset: nine failures at the
 * end of one minute and nine at the start of the next look like nine to a
 * counter with a threshold of ten, and like eighteen to anyone watching.
 *
 * Only outcomes the route is answerable for are ever pushed here. Caller faults
 * and quota events are counted elsewhere, because a rejected image is neither
 * evidence that the model is sick nor evidence that it is well, and letting it
 * into the denominator quietly dilutes a real failure rate toward zero.
 */
export class RollingWindow {
  private readonly stamps: Float64Array;
  private readonly outcomes: Uint8Array;
  private head = 0;
  private count = 0;
  private succ = 0;
  private fail = 0;
  private overflow = 0;
  private lastPush: number | null = null;

  constructor(
    private readonly windowMs: number,
    readonly capacity: number,
  ) {
    this.stamps = new Float64Array(capacity);
    this.outcomes = new Uint8Array(capacity);
  }

  /** Attributable successes currently inside the window. */
  get successes(): number {
    return this.succ;
  }

  /** Attributable provider failures currently inside the window. */
  get failures(): number {
    return this.fail;
  }

  get size(): number {
    return this.count;
  }

  /** Samples discarded because the ring was full rather than because they aged out. */
  get overflowed(): number {
    return this.overflow;
  }

  /** Newest sample ever pushed, retained after pruning so staleness stays reportable. */
  get lastPushedAt(): number | null {
    return this.lastPush;
  }

  get oldestAt(): number | null {
    if (this.count === 0) return null;
    return this.stamps[this.head] as number;
  }

  /** Drop everything that is now older than the window. */
  prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.count > 0 && (this.stamps[this.head] as number) <= cutoff) {
      this.dropOldest();
    }
  }

  push(at: number, ok: boolean): void {
    this.prune(at);
    if (this.count === this.capacity) {
      // Losing the oldest in flight sample is better than growing without
      // bound, but it silently narrows the window, so it is reported.
      this.dropOldest();
      this.overflow++;
    }
    const index = (this.head + this.count) % this.capacity;
    this.stamps[index] = at;
    this.outcomes[index] = ok ? 1 : 0;
    this.count++;
    if (ok) this.succ++;
    else this.fail++;
    this.lastPush = at;
  }

  /**
   * Forget every sample while keeping lastPushedAt. Used when the breaker trips,
   * where retaining the counts is the bug this module exists to avoid.
   */
  clear(): void {
    this.head = 0;
    this.count = 0;
    this.succ = 0;
    this.fail = 0;
  }

  private dropOldest(): void {
    if (this.outcomes[this.head] === 1) this.succ--;
    else this.fail--;
    this.head = (this.head + 1) % this.capacity;
    this.count--;
  }
}
