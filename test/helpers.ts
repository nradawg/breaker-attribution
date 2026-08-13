import type { BreakerOptions } from '../src/index.js';

/** Small enough that a test can drive a full trip and recovery in a few lines. */
export const TEST_OPTIONS: BreakerOptions = {
  windowMs: 1000,
  minimumThroughput: 4,
  minimumFailures: 2,
  failureRatio: 0.5,
  openMs: 100,
  maxOpenMs: 10_000,
  backoffFactor: 2,
  stabilityMs: 500,
  halfOpenSuccesses: 2,
  probeIntervalMs: 10,
  probeTimeoutMs: 50,
  maxSamples: 64,
};

/**
 * The breaker this repository exists to argue with.
 *
 * It does everything the short version does: counts any non success against the
 * route, keys on a family derived by splitting the target string, keeps the
 * window across a trip, and closes on the first success after the cooldown.
 * Tests use it to show that the scenarios below are not hypothetical.
 */
export class NaiveBreaker {
  private readonly events = new Map<string, { at: number; ok: boolean }[]>();
  private readonly openUntil = new Map<string, number>();

  constructor(
    private readonly windowMs = 1000,
    private readonly threshold = 4,
    private readonly cooldownMs = 100,
  ) {}

  /** Splitting the target on a delimiter is exactly how siblings get taken down. */
  family(target: string): string {
    const slash = target.indexOf('/');
    return slash === -1 ? target : target.slice(0, slash);
  }

  state(target: string, now: number): 'open' | 'closed' {
    const until = this.openUntil.get(this.family(target));
    return until !== undefined && now < until ? 'open' : 'closed';
  }

  allow(target: string, now: number): boolean {
    return this.state(target, now) === 'closed';
  }

  record(target: string, ok: boolean, now: number): void {
    const key = this.family(target);
    const until = this.openUntil.get(key);
    if (until !== undefined) {
      if (now < until) return;
      // Half open, with a sample size of one and the old window still in place.
      if (ok) this.openUntil.delete(key);
      else this.openUntil.set(key, now + this.cooldownMs);
      return;
    }
    const list = this.events.get(key) ?? [];
    list.push({ at: now, ok });
    while (list.length > 0 && (list[0] as { at: number }).at <= now - this.windowMs) list.shift();
    this.events.set(key, list);
    const failures = list.filter((e) => !e.ok).length;
    if (failures >= this.threshold) this.openUntil.set(key, now + this.cooldownMs);
  }
}
