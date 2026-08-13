import { describe as suite, expect, it } from 'vitest';
import { Breaker, BreakerError, DEFAULTS, resolveOptions, type BreakerOptions } from '../src/index.js';
import { TEST_OPTIONS } from './helpers.js';

function make(overrides: BreakerOptions = {}) {
  return new Breaker(resolveOptions({ ...TEST_OPTIONS, ...overrides }));
}

/** Drive the breaker to open with the minimum evidence the config accepts. */
function trip(b: Breaker, from = 0): number {
  let at = from;
  for (let i = 0; i < 4; i++) {
    b.advance(at);
    b.settle(at, 'fault');
    at += 1;
  }
  return at - 1;
}

suite('option resolution refuses configurations that fail quietly', () => {
  it('fills in every default', () => {
    expect(resolveOptions()).toEqual(DEFAULTS);
  });

  it('rejects a window of zero', () => {
    expect(() => resolveOptions({ windowMs: 0 })).toThrow(/instantly stale/);
  });

  it('rejects a non integer throughput floor', () => {
    expect(() => resolveOptions({ minimumThroughput: 2.5 })).toThrow(BreakerError);
  });

  it('rejects a failure ratio of zero or above one', () => {
    expect(() => resolveOptions({ failureRatio: 0 })).toThrow(/first attributable failure/);
    expect(() => resolveOptions({ failureRatio: 1.5 })).toThrow(BreakerError);
  });

  it('rejects a backoff factor below one', () => {
    expect(() => resolveOptions({ backoffFactor: 0.5 })).toThrow(/tight probe loop/);
  });

  it('rejects a cap below the first open period', () => {
    expect(() => resolveOptions({ openMs: 1000, maxOpenMs: 500 })).toThrow(/shorten the wait/);
  });

  it('rejects a ring too small to ever satisfy the trip condition', () => {
    expect(() => resolveOptions({ maxSamples: 10, minimumThroughput: 20 })).toThrow(/never open no matter how badly/);
  });

  it('rejects NaN', () => {
    expect(() => resolveOptions({ openMs: Number.NaN })).toThrow(BreakerError);
  });

  it('rejects a non object', () => {
    expect(() => resolveOptions(7 as never)).toThrow(/an object is required/);
  });
});

suite('tripping', () => {
  it('opens once the throughput floor, the failure floor, and the ratio are all met', () => {
    const b = make();
    expect(trip(b)).toBe(3);
    expect(b.state).toBe('open');
  });

  it('stays closed below the throughput floor even at a hundred percent failure', () => {
    const b = make();
    b.settle(0, 'fault');
    b.settle(1, 'fault');
    b.settle(2, 'fault');
    expect(b.state).toBe('closed');
  });

  it('stays closed below the failure floor', () => {
    // Three failures out of five is sixty percent, well past the ratio, and the
    // absolute floor is the only thing holding the breaker shut.
    const b = make({ minimumFailures: 5 });
    b.settle(0, 'fault');
    b.settle(1, 'fault');
    b.settle(2, 'success');
    b.settle(3, 'success');
    b.settle(4, 'fault');
    expect(b.state).toBe('closed');
  });

  it('stays closed when the failure share is below the ratio', () => {
    const b = make();
    b.settle(0, 'fault');
    b.settle(1, 'fault');
    for (const at of [2, 3, 4, 5]) b.settle(at, 'success');
    b.settle(6, 'fault');
    expect(b.state).toBe('closed');
  });

  it('never trips on wasted evidence, however much of it arrives', () => {
    const b = make();
    for (let at = 0; at < 100; at++) b.settle(at, 'wasted');
    expect(b.state).toBe('closed');
    expect(b.evidence.failures).toBe(0);
    expect(b.evidence.successes).toBe(0);
  });

  it('does not trip on failures that have already aged out of the window', () => {
    const b = make();
    b.settle(0, 'fault');
    b.settle(1, 'fault');
    b.settle(2000, 'fault');
    b.settle(2001, 'fault');
    expect(b.state).toBe('closed');
  });
});

suite('the window while open', () => {
  it('discards the evidence that caused the trip', () => {
    const b = make();
    trip(b);
    expect(b.evidence.failures).toBe(0);
    expect(b.evidence.successes).toBe(0);
  });

  it('does not re-trip on a single failure after recovering', () => {
    // Keeping the pre-trip counts is what makes a recovered breaker reopen on
    // the first hiccup, since the old failures still satisfy the condition.
    const b = make();
    const at = trip(b);
    b.advance(at + 100);
    b.admit(at + 100);
    b.settle(at + 100, 'success');
    b.advance(at + 110);
    b.admit(at + 110);
    expect(b.settle(at + 110, 'success')).toBe('closed');
    b.settle(at + 111, 'fault');
    expect(b.state).toBe('closed');
    expect(b.evidence.failures).toBe(1);
  });

  it('counts an outcome that arrives while open as late, not as evidence', () => {
    const b = make();
    const at = trip(b);
    b.settle(at, 'success');
    expect(b.state).toBe('open');
    expect(b.lateSettles).toBe(1);
    expect(b.evidence.successes).toBe(0);
  });
});

suite('half open admits probes rather than traffic', () => {
  it('denies everything until the open period elapses', () => {
    const b = make();
    const at = trip(b);
    b.advance(at + 50);
    const d = b.peek(at + 50);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('open');
    expect(d.retryAtMs).toBe(at + 100);
  });

  it('moves to half open on time alone, with no traffic at all', () => {
    const b = make();
    const at = trip(b);
    expect(b.advance(at + 100)).toBe('halfOpen');
    expect(b.state).toBe('halfOpen');
  });

  it('admits one probe and denies the rest until it settles', () => {
    const b = make();
    const at = trip(b);
    b.advance(at + 100);
    expect(b.peek(at + 100).reason).toBe('probe');
    b.admit(at + 100);
    expect(b.peek(at + 101).reason).toBe('probeInFlight');
    expect(b.peek(at + 101).allowed).toBe(false);
  });

  it('enforces a gap between probes so a retry burst cannot supply the quorum', () => {
    const b = make();
    const at = trip(b);
    b.advance(at + 100);
    b.admit(at + 100);
    b.settle(at + 100, 'success');
    const d = b.peek(at + 101);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('probeCooldown');
    expect(d.retryAtMs).toBe(at + 110);
    expect(b.peek(at + 110).reason).toBe('probe');
  });

  it('needs the full quorum before closing', () => {
    const b = make({ halfOpenSuccesses: 3 });
    const at = trip(b);
    let now = at + 100;
    for (let i = 0; i < 2; i++) {
      b.advance(now);
      b.admit(now);
      expect(b.settle(now, 'success')).not.toBe('closed');
      expect(b.state).toBe('halfOpen');
      now += 10;
    }
    b.advance(now);
    b.admit(now);
    expect(b.settle(now, 'success')).toBe('closed');
  });

  it('reopens with a longer wait when a probe genuinely fails', () => {
    const b = make();
    const at = trip(b);
    b.advance(at + 100);
    b.admit(at + 100);
    expect(b.settle(at + 100, 'fault')).toBe('opened');
    expect(b.state).toBe('open');
    expect(b.consecutiveTrips).toBe(2);
    expect(b.openUntilMs).toBe(at + 100 + 200);
  });

  it('caps the backed off wait', () => {
    const b = make({ maxOpenMs: 250 });
    let at = trip(b);
    for (let i = 0; i < 6; i++) {
      at += 250;
      b.advance(at);
      b.admit(at);
      b.settle(at, 'fault');
    }
    expect(b.openUntilMs).toBe(at + 250);
  });

  it('treats a probe that failed because of the caller as wasted, not failed', () => {
    const b = make();
    const at = trip(b);
    b.advance(at + 100);
    b.admit(at + 100);
    expect(b.settle(at + 100, 'wasted')).not.toBe('opened');
    expect(b.state).toBe('halfOpen');
    // No cooldown either, because nothing was learned about the route.
    expect(b.peek(at + 101).reason).toBe('probe');
  });

  it('does not count a probe success that was never admitted', () => {
    const b = make();
    const at = trip(b);
    b.advance(at + 100);
    b.settle(at + 100, 'success');
    expect(b.probeSuccesses).toBe(0);
    expect(b.lateSettles).toBe(1);
  });

  it('reopens when an admitted probe is never recorded', () => {
    const b = make();
    const at = trip(b);
    b.advance(at + 100);
    b.admit(at + 100);
    b.advance(at + 150);
    expect(b.state).toBe('open');
    expect(b.abandonedProbes).toBe(1);
    expect(b.consecutiveTrips).toBe(2);
  });
});

suite('backoff forgiveness', () => {
  function recover(b: Breaker, from: number): number {
    let now = from;
    for (let i = 0; i < 2; i++) {
      b.advance(now);
      b.admit(now);
      b.settle(now, 'success');
      now += 10;
    }
    return now;
  }

  it('keeps the backoff when the breaker closes and reopens quickly', () => {
    const b = make();
    const at = trip(b);
    const closedAt = recover(b, at + 100);
    expect(b.state).toBe('closed');
    trip(b, closedAt);
    expect(b.consecutiveTrips).toBe(2);
  });

  it('forgives the backoff after the stability period', () => {
    const b = make();
    const at = trip(b);
    const closedAt = recover(b, at + 100);
    b.advance(closedAt + 500);
    expect(b.consecutiveTrips).toBe(0);
  });
});

suite('reset', () => {
  it('returns an open breaker to a clean closed state', () => {
    const b = make();
    trip(b);
    b.reset();
    expect(b.state).toBe('closed');
    expect(b.consecutiveTrips).toBe(0);
    expect(b.evidence.failures).toBe(0);
    expect(b.peek(0).allowed).toBe(true);
  });
});
