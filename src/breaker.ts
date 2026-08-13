/**
 * The state machine for one route.
 *
 * Three things about the arithmetic are deliberate and none of them are what a
 * short implementation does:
 *
 *   THE WINDOW IS CLEARED WHEN THE BREAKER TRIPS. While open the route gets no
 *   traffic, so a retained window keeps the exact counts that justified the
 *   trip. The first probe then lands in a window that already satisfies the trip
 *   condition, and the breaker reopens no matter what the probe returned. Some
 *   implementations survive this only because the window happens to age out
 *   first, which makes recovery depend on whether openMs is longer than
 *   windowMs. Clearing makes recovery depend on the probes instead.
 *
 *   CLOSING TAKES A QUORUM OF PROBES, SPREAD OVER TIME. One success closes the
 *   breaker on a sample of one, and the first request after an outage is
 *   frequently the cheapest one in the queue. Worse, a client that retries three
 *   times in six milliseconds supplies three successes that are really one
 *   observation. probeIntervalMs is what makes them three.
 *
 *   A PROBE THAT FAILS BECAUSE OF THE CALLER IS NOT A FAILED PROBE. It is a
 *   wasted one. Reopening on a rejected image would let one malformed request in
 *   the retry queue hold the breaker open indefinitely.
 */
import { BreakerError, describe } from './errors.js';
import { RollingWindow } from './window.js';

export type BreakerState = 'closed' | 'open' | 'halfOpen';

/** What one settled outcome is worth to this breaker. */
export type Evidence =
  /** The route answered. Counts toward health and toward closing. */
  | 'success'
  /** The route is answerable for the failure. Counts toward tripping. */
  | 'fault'
  /** Somebody else's fault. Counted for reporting, never for the decision. */
  | 'wasted';

export type Transition = 'none' | 'opened' | 'halfOpen' | 'closed';

export type DecisionReason =
  | 'closed'
  | 'probe'
  | 'open'
  | 'probeInFlight'
  | 'probeCooldown';

export interface Decision {
  allowed: boolean;
  state: BreakerState;
  reason: DecisionReason;
  /** Clock value at which the caller may usefully ask again, when known. */
  retryAtMs: number | null;
}

export interface BreakerOptions {
  /** Length of the sliding evidence window, in clock units. */
  windowMs?: number;
  /** Attributable outcomes required in the window before any ratio is believed. */
  minimumThroughput?: number;
  /** Attributable failures required in the window before any ratio is believed. */
  minimumFailures?: number;
  /** Failure share of attributable traffic that trips the breaker. */
  failureRatio?: number;
  /** How long the first open period lasts. */
  openMs?: number;
  /** Ceiling on the backed off open period. */
  maxOpenMs?: number;
  /** Multiplier applied per consecutive trip. */
  backoffFactor?: number;
  /** How long the breaker must stay closed before the backoff is forgiven. */
  stabilityMs?: number;
  /** Successful probes required to close from half open. */
  halfOpenSuccesses?: number;
  /** Minimum gap between probes, so a retry burst cannot supply the quorum. */
  probeIntervalMs?: number;
  /** How long an admitted probe may go unrecorded before it is treated as failed. */
  probeTimeoutMs?: number;
  /** Ring capacity for the evidence window. */
  maxSamples?: number;
}

export type ResolvedBreakerOptions = Required<BreakerOptions>;

export const DEFAULTS: ResolvedBreakerOptions = {
  windowMs: 60_000,
  minimumThroughput: 20,
  minimumFailures: 5,
  failureRatio: 0.5,
  openMs: 10_000,
  maxOpenMs: 300_000,
  backoffFactor: 2,
  stabilityMs: 120_000,
  halfOpenSuccesses: 3,
  probeIntervalMs: 1_000,
  probeTimeoutMs: 30_000,
  maxSamples: 4096,
};

/**
 * Each field carries the reason it is bounded, because a breaker misconfigured
 * in any of these ways fails quietly: it either never opens or never closes,
 * and both look like "the breaker is fine" from the outside.
 */
const SPEC: Record<keyof ResolvedBreakerOptions, { min: number; max?: number; int?: boolean; why: string }> = {
  windowMs: { min: 1, why: 'The window is the span the failure ratio is measured over, so a span of zero would make every sample instantly stale and the breaker could never trip.' },
  minimumThroughput: { min: 1, int: true, why: 'This is what stops one failed request out of one from reading as a hundred percent failure rate.' },
  minimumFailures: { min: 1, int: true, why: 'A ratio alone trips on a handful of failures in a quiet window, so an absolute floor is required as well.' },
  failureRatio: { min: Number.EPSILON, max: 1, why: 'A ratio of zero would trip on the first attributable failure, and a ratio above one could never be reached.' },
  openMs: { min: 1, why: 'This is how long traffic is held off before the first probe, and zero would probe immediately, which is the same as having no breaker.' },
  maxOpenMs: { min: 1, why: 'The backed off open period is capped here, so a long outage cannot push recovery hours into the future.' },
  backoffFactor: { min: 1, why: 'A factor below one shortens the open period after each failed recovery, which turns a persistent outage into a tight probe loop against a provider that is already struggling.' },
  stabilityMs: { min: 0, why: 'This is how long the breaker must stay closed before the backoff is forgiven, and it is what stops a flapping route from getting the shortest open period every cycle.' },
  halfOpenSuccesses: { min: 1, int: true, why: 'Closing on one probe closes on a sample of one, which is how a breaker reopens seconds after it recovered.' },
  probeIntervalMs: { min: 0, why: 'Probes closer together than this are one observation wearing several hats, so the gap is what makes the quorum mean anything.' },
  probeTimeoutMs: { min: 1, why: 'An admitted probe whose outcome is never recorded would otherwise hold half open forever, and no further probe would be admitted.' },
  maxSamples: { min: 1, int: true, why: 'This bounds the memory one route can consume.' },
};

export function resolveOptions(options: BreakerOptions = {}): ResolvedBreakerOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new BreakerError(
      `Breaker options were ${describe(options)}, but an object is required. Pass an options object, or omit ` +
        'the argument entirely to accept every default.',
      'badConfig',
    );
  }
  const merged = { ...DEFAULTS, ...options };
  const resolved = {} as ResolvedBreakerOptions;
  for (const key of Object.keys(SPEC) as (keyof ResolvedBreakerOptions)[]) {
    const spec = SPEC[key];
    const value = merged[key];
    const finite = typeof value === 'number' && Number.isFinite(value);
    const inRange = finite && value >= spec.min && (spec.max === undefined || value <= spec.max);
    if (!finite || !inRange || (spec.int && !Number.isInteger(value))) {
      const range = spec.max === undefined ? `at least ${spec.min}` : `between ${spec.min} and ${spec.max} inclusive`;
      throw new BreakerError(
        `${key} was ${describe(value)}, but it has to be a finite ${spec.int ? 'integer' : 'number'} ${range}. ` +
          `${spec.why} Pass a valid value, or leave the option out to accept the default of ${DEFAULTS[key]}.`,
        'badConfig',
      );
    }
    resolved[key] = value;
  }

  if (resolved.maxOpenMs < resolved.openMs) {
    throw new BreakerError(
      `maxOpenMs is ${resolved.maxOpenMs} but openMs is ${resolved.openMs}, so the cap is below the first open ` +
        'period and the backoff would shorten the wait instead of lengthening it. Raise maxOpenMs to at least ' +
        'openMs, or lower openMs.',
      'badConfig',
    );
  }
  if (resolved.maxSamples < resolved.minimumThroughput) {
    throw new BreakerError(
      `maxSamples is ${resolved.maxSamples} but minimumThroughput is ${resolved.minimumThroughput}, so the ` +
        'evidence ring can never hold enough samples to satisfy the trip condition and this breaker would never ' +
        'open no matter how badly the route failed. Raise maxSamples above minimumThroughput, or lower ' +
        'minimumThroughput.',
      'badConfig',
    );
  }
  return resolved;
}

export class Breaker {
  private phase: BreakerState = 'closed';
  private opensAt = 0;
  private trips = 0;
  private closedSince: number | null = null;
  private probeStartedAt: number | null = null;
  private lastProbeAt: number | null = null;
  private probeWins = 0;
  private late = 0;
  private abandoned = 0;
  private pending: Transition = 'none';
  private readonly window: RollingWindow;

  constructor(readonly options: ResolvedBreakerOptions) {
    this.window = new RollingWindow(options.windowMs, options.maxSamples);
  }

  get state(): BreakerState {
    return this.phase;
  }

  get consecutiveTrips(): number {
    return this.trips;
  }

  get openUntilMs(): number | null {
    return this.phase === 'open' ? this.opensAt : null;
  }

  get probeSuccesses(): number {
    return this.probeWins;
  }

  /** Outcomes recorded for requests that were in flight before the state changed. */
  get lateSettles(): number {
    return this.late;
  }

  /** Probes admitted whose outcome was never recorded. */
  get abandonedProbes(): number {
    return this.abandoned;
  }

  get evidence(): { successes: number; failures: number; overflowed: number; lastAt: number | null } {
    return {
      successes: this.window.successes,
      failures: this.window.failures,
      overflowed: this.window.overflowed,
      lastAt: this.window.lastPushedAt,
    };
  }

  /**
   * Apply every transition that time alone causes. Called before peek and before
   * settle so both see the same state, and so a breaker that stops receiving
   * traffic entirely still leaves open on schedule.
   */
  advance(now: number): Transition {
    let moved: Transition = 'none';
    if (this.phase === 'open' && now >= this.opensAt) {
      this.phase = 'halfOpen';
      this.probeWins = 0;
      this.probeStartedAt = null;
      this.lastProbeAt = null;
      moved = 'halfOpen';
    }
    if (
      this.phase === 'halfOpen' &&
      this.probeStartedAt !== null &&
      now - this.probeStartedAt >= this.options.probeTimeoutMs
    ) {
      // A probe nobody settled tells us nothing, but holding half open on it
      // forever tells us less. Treating it as a failure is the honest reading:
      // the request did not come back.
      this.abandoned++;
      this.probeStartedAt = null;
      this.trip(now);
      moved = 'opened';
    }
    if (
      this.phase === 'closed' &&
      this.trips > 0 &&
      this.closedSince !== null &&
      now - this.closedSince >= this.options.stabilityMs
    ) {
      // Forgiving the backoff on the first success after closing would let a
      // route that flaps every thirty seconds keep the shortest open period
      // forever. It has to hold for a while to earn the reset.
      this.trips = 0;
    }
    if (moved !== 'none') this.pending = moved;
    return moved;
  }

  /** The decision, with no side effects. advance must have been called first. */
  peek(now: number): Decision {
    if (this.phase === 'closed') {
      return { allowed: true, state: 'closed', reason: 'closed', retryAtMs: null };
    }
    if (this.phase === 'open') {
      return { allowed: false, state: 'open', reason: 'open', retryAtMs: this.opensAt };
    }
    if (this.probeStartedAt !== null) {
      return {
        allowed: false,
        state: 'halfOpen',
        reason: 'probeInFlight',
        retryAtMs: this.probeStartedAt + this.options.probeTimeoutMs,
      };
    }
    if (this.lastProbeAt !== null && now - this.lastProbeAt < this.options.probeIntervalMs) {
      return {
        allowed: false,
        state: 'halfOpen',
        reason: 'probeCooldown',
        retryAtMs: this.lastProbeAt + this.options.probeIntervalMs,
      };
    }
    return { allowed: true, state: 'halfOpen', reason: 'probe', retryAtMs: null };
  }

  /** Mark a probe as outstanding. Only meaningful in half open. */
  admit(now: number): void {
    if (this.phase === 'halfOpen') this.probeStartedAt = now;
  }

  settle(now: number, evidence: Evidence): Transition {
    const carried = this.pending;
    this.pending = 'none';
    const result = this.applySettle(now, evidence);
    return result === 'none' ? carried : result;
  }

  reset(): void {
    this.phase = 'closed';
    this.opensAt = 0;
    this.trips = 0;
    this.closedSince = null;
    this.probeStartedAt = null;
    this.lastProbeAt = null;
    this.probeWins = 0;
    this.pending = 'none';
    this.window.clear();
  }

  private applySettle(now: number, evidence: Evidence): Transition {
    if (this.phase === 'open') {
      // The request was issued before the trip. It cannot close the breaker and
      // it cannot deepen it, because the window it belonged to is gone.
      this.late++;
      return 'none';
    }

    if (this.phase === 'halfOpen') {
      if (this.probeStartedAt === null) {
        this.late++;
        return 'none';
      }
      this.probeStartedAt = null;
      if (evidence === 'wasted') {
        // Not a verdict on the route. Do not start the cooldown, so the next
        // request can take the probe slot straight away.
        this.lastProbeAt = null;
        return 'none';
      }
      if (evidence === 'fault') {
        this.trip(now);
        return 'opened';
      }
      this.probeWins++;
      this.lastProbeAt = now;
      if (this.probeWins >= this.options.halfOpenSuccesses) {
        this.phase = 'closed';
        this.closedSince = now;
        this.probeWins = 0;
        this.lastProbeAt = null;
        // Start from no evidence rather than from whatever survived the outage.
        this.window.clear();
        return 'closed';
      }
      return 'none';
    }

    if (evidence === 'wasted') return 'none';
    this.window.push(now, evidence === 'success');
    if (evidence === 'fault' && this.shouldTrip()) {
      this.trip(now);
      return 'opened';
    }
    return 'none';
  }

  private shouldTrip(): boolean {
    const total = this.window.successes + this.window.failures;
    if (total < this.options.minimumThroughput) return false;
    if (this.window.failures < this.options.minimumFailures) return false;
    return this.window.failures / total >= this.options.failureRatio;
  }

  private trip(now: number): void {
    const { openMs, maxOpenMs, backoffFactor } = this.options;
    this.phase = 'open';
    this.opensAt = now + Math.min(maxOpenMs, openMs * Math.pow(backoffFactor, this.trips));
    this.trips++;
    this.closedSince = null;
    this.probeWins = 0;
    this.probeStartedAt = null;
    this.lastProbeAt = null;
    this.window.clear();
  }
}
