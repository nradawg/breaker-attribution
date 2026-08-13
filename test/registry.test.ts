import { describe as suite, expect, it } from 'vitest';
import { BreakerError, Breakers, type AttributionRule, type RegistryOptions } from '../src/index.js';
import { TEST_OPTIONS } from './helpers.js';

const T = 'openai/gpt-4o';
const SIBLING = 'openai/gpt-4o-mini';

function registry(extra: RegistryOptions = {}): Breakers {
  return new Breakers({ breaker: TEST_OPTIONS, ...extra });
}

/** Four provider faults is the minimum this configuration accepts as a trip. */
function breakIt(r: Breakers, target = T, from = 0): number {
  for (let i = 0; i < 4; i++) r.record({ target, ok: false, signal: { status: 500 }, at: from + i });
  return from + 3;
}

/** Take the breaker from open back to closed through the probe sequence. */
function recover(r: Breakers, openedAt: number, target = T): number {
  let now = openedAt + 100;
  for (let i = 0; i < 2; i++) {
    r.allow(target, now);
    r.record({ target, ok: true, at: now + 1 });
    now += 11;
  }
  return now;
}

suite('only the provider can open a breaker', () => {
  it('never opens on client caused rejections', () => {
    const r = registry();
    for (let i = 0; i < 20; i++) {
      r.record({ target: T, ok: false, signal: { status: 400, code: 'context_length_exceeded' }, at: i });
    }
    const stats = r.stats(T, 20);
    expect(stats.state).toBe('closed');
    expect(stats.callerFaults).toBe(20);
    expect(stats.providerFailures).toBe(0);
    expect(r.allow(T, 21).allowed).toBe(true);
  });

  it('never opens on rate limiting', () => {
    const r = registry();
    for (let i = 0; i < 20; i++) {
      r.record({ target: T, ok: false, signal: { status: 429, retryAfterMs: 500 }, at: i });
    }
    expect(r.stats(T, 20).state).toBe('closed');
    expect(r.stats(T, 20).quotaEvents).toBe(20);
  });

  it('never opens on an expired key', () => {
    const r = registry();
    for (let i = 0; i < 20; i++) r.record({ target: T, ok: false, signal: { status: 401 }, at: i });
    expect(r.stats(T, 20).state).toBe('closed');
  });

  it('opens on provider faults', () => {
    const r = registry();
    breakIt(r);
    expect(r.stats(T).state).toBe('open');
    const d = r.allow(T, 5);
    expect(d.allowed).toBe(false);
    expect(d.scope).toBe('model');
    expect(d.retryAtMs).toBe(103);
  });

  it('keeps caller faults out of the denominator, so they cannot dilute a real failure rate', () => {
    const r = registry();
    // Two provider faults among a hundred requests would be a two percent
    // failure rate if the caller faults counted. They do not, so this is a
    // hundred percent failure rate on a sample of two, which is below the floor.
    for (let i = 0; i < 98; i++) {
      r.record({ target: T, ok: false, signal: { status: 400 }, at: i });
    }
    r.record({ target: T, ok: false, signal: { status: 500 }, at: 98 });
    r.record({ target: T, ok: false, signal: { status: 500 }, at: 99 });
    const stats = r.stats(T, 100);
    expect(stats.failureRatio).toBe(1);
    expect(stats.providerFailures).toBe(2);
    expect(stats.state).toBe('closed');
  });
});

suite('failures nobody can place', () => {
  it('quarantines them by default and keeps them visible', () => {
    const r = registry();
    for (let i = 0; i < 10; i++) {
      r.record({ target: T, ok: false, signal: { transport: 'timeout', phase: 'stream' }, at: i });
    }
    const stats = r.stats(T, 10);
    expect(stats.state).toBe('closed');
    expect(stats.unattributed).toBe(10);
    expect(stats.attributionCoverage).toBe(0);
  });

  it('refuses the outcome when the policy says to refuse', () => {
    const r = registry({ unattributedPolicy: 'throw' });
    try {
      r.record({ target: T, ok: false, signal: { transport: 'timeout', phase: 'stream' }, at: 0 });
      expect.unreachable('record should have refused');
    } catch (error) {
      expect(error).toBeInstanceOf(BreakerError);
      expect((error as BreakerError).code).toBe('unattributable');
      expect((error as BreakerError).message).toMatch(/could not be attributed/);
    }
  });

  it('charges them to the provider only when you say so explicitly', () => {
    const r = registry({ unattributedPolicy: 'provider' });
    for (let i = 0; i < 4; i++) {
      r.record({ target: T, ok: false, signal: { transport: 'timeout', phase: 'stream' }, at: i });
    }
    expect(r.stats(T).state).toBe('open');
  });

  it('reports coverage so a stale rule table is visible before it matters', () => {
    const r = registry();
    r.record({ target: T, ok: false, signal: { status: 500 }, at: 0 });
    r.record({ target: T, ok: false, signal: { status: 400 }, at: 1 });
    r.record({ target: T, ok: false, signal: { code: 'flarn' }, at: 2 });
    expect(r.stats(T, 3).attributionCoverage).toBeCloseTo(2 / 3);
  });

  it('reports null coverage when nothing has failed', () => {
    const r = registry();
    r.record({ target: T, ok: true, at: 0 });
    expect(r.stats(T, 1).attributionCoverage).toBeNull();
    expect(r.stats(T, 1).failureRatio).toBe(0);
  });
});

suite('siblings', () => {
  it('leaves a sibling alone when there is no grouping', () => {
    const r = registry();
    breakIt(r);
    expect(r.allow(T, 5).allowed).toBe(false);
    expect(r.allow(SIBLING, 5).allowed).toBe(true);
  });

  it('leaves a sibling alone even with grouping, for a model scoped fault', () => {
    const r = registry({ endpointOf: (t) => t.split('/')[0] ?? t });
    breakIt(r);
    expect(r.allow(SIBLING, 5).allowed).toBe(true);
    expect(r.stats(T, 5).endpointState).toBe('closed');
  });

  it('takes the siblings down only when the provider says the host is the problem', () => {
    const r = registry({ endpointOf: (t) => t.split('/')[0] ?? t });
    for (let i = 0; i < 4; i++) r.record({ target: T, ok: false, signal: { transport: 'dns' }, at: i });
    const d = r.allow(SIBLING, 5);
    expect(d.allowed).toBe(false);
    expect(d.scope).toBe('endpoint');
  });

  it('feeds successes to the endpoint so one model failing does not starve it of evidence', () => {
    const r = registry({ endpointOf: (t) => t.split('/')[0] ?? t });
    for (let i = 0; i < 10; i++) r.record({ target: SIBLING, ok: true, at: i });
    for (let i = 10; i < 14; i++) r.record({ target: T, ok: false, signal: { status: 500 }, at: i });
    expect(r.stats(T, 14).state).toBe('open');
    expect(r.stats(T, 14).endpointState).toBe('closed');
  });

  it('refuses an endpoint resolver that returns nothing usable', () => {
    const r = registry({ endpointOf: () => '  ' });
    expect(() => r.allow(T, 0)).toThrow(/non empty string naming the shared host/);
  });
});

suite('recovery', () => {
  it('does not close on a single probe', () => {
    const r = registry();
    const at = breakIt(r);
    r.allow(T, at + 100);
    const result = r.record({ target: T, ok: true, at: at + 101 });
    expect(result.state).toBe('halfOpen');
  });

  it('refuses a second probe until the interval has passed', () => {
    const r = registry();
    const at = breakIt(r);
    r.allow(T, at + 100);
    r.record({ target: T, ok: true, at: at + 101 });
    const d = r.allow(T, at + 102);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('probeCooldown');
  });

  it('closes once the quorum arrives, spread out', () => {
    const r = registry();
    const at = breakIt(r);
    const closedAt = recover(r, at);
    expect(r.stats(T, closedAt).state).toBe('closed');
  });

  it('starts from an empty window after closing, so one failure does not reopen it', () => {
    const r = registry();
    const at = breakIt(r);
    const closedAt = recover(r, at);
    r.record({ target: T, ok: false, signal: { status: 500 }, at: closedAt });
    const stats = r.stats(T, closedAt);
    expect(stats.state).toBe('closed');
    expect(stats.providerFailures).toBe(1);
  });

  it('does not let a caller fault waste the recovery', () => {
    const r = registry();
    const at = breakIt(r);
    r.allow(T, at + 100);
    const wasted = r.record({
      target: T,
      ok: false,
      signal: { status: 400, code: 'invalid_image_format' },
      at: at + 101,
    });
    expect(wasted.evidence).toBe('wasted');
    expect(wasted.state).toBe('halfOpen');
    // The slot is free again immediately, since nothing was learned.
    expect(r.allow(T, at + 102).allowed).toBe(true);
  });

  it('reopens with a longer wait when a probe hits a real provider fault', () => {
    const r = registry();
    const at = breakIt(r);
    r.allow(T, at + 100);
    const again = r.record({ target: T, ok: false, signal: { status: 503 }, at: at + 101 });
    expect(again.transition).toBe('opened');
    expect(r.stats(T).consecutiveTrips).toBe(2);
    expect(r.stats(T).openUntilMs).toBe(at + 101 + 200);
  });
});

suite('targets are opaque keys', () => {
  it('refuses two spellings of one route', () => {
    const r = registry();
    r.record({ target: T, ok: true, at: 0 });
    try {
      r.record({ target: 'openai/GPT-4o', ok: true, at: 1 });
      expect.unreachable('the second spelling should have been refused');
    } catch (error) {
      expect((error as BreakerError).code).toBe('ambiguousTarget');
      expect((error as BreakerError).message).toMatch(/only by case or internal/);
    }
  });

  it('refuses a target with surrounding whitespace', () => {
    const r = registry();
    expect(() => r.allow(' openai/gpt-4o', 0)).toThrow(/leading or trailing whitespace/);
  });

  it('refuses an empty target', () => {
    const r = registry();
    expect(() => r.allow('   ', 0)).toThrow(/cannot identify a route/);
  });

  it('refuses a target that is not a string', () => {
    const r = registry();
    expect(() => r.allow(42 as never, 0)).toThrow(/never parsed/);
  });

  it('keeps every distinct target separate and listable', () => {
    const r = registry();
    r.record({ target: T, ok: true, at: 0 });
    r.record({ target: SIBLING, ok: true, at: 1 });
    expect(r.targets()).toEqual([T, SIBLING]);
  });
});

suite('malformed outcomes', () => {
  it('refuses a success that carries a fault', () => {
    const r = registry();
    expect(() => r.record({ target: T, ok: true, signal: { status: 500 }, at: 0 })).toThrow(/nobody to blame/);
  });

  it('refuses an outcome that both asks for and states an attribution', () => {
    const r = registry();
    expect(() =>
      r.record({ target: T, ok: false, signal: { status: 500 }, fault: { owner: 'caller' }, at: 0 }),
    ).toThrow(/no principled way to pick a winner/);
  });

  it('refuses a non boolean ok', () => {
    const r = registry();
    expect(() => r.record({ target: T, ok: 'yes' as never, at: 0 })).toThrow(/has to be a boolean/);
  });

  it('refuses a fault owner it does not recognise', () => {
    const r = registry();
    expect(() => r.record({ target: T, ok: false, fault: { owner: 'network' as never }, at: 0 })).toThrow(
      /provider, caller, quota, or unknown/,
    );
  });

  it('accepts an attribution you made yourself', () => {
    const r = registry();
    for (let i = 0; i < 4; i++) {
      r.record({ target: T, ok: false, fault: { owner: 'provider', reason: 'houseRule' }, at: i });
    }
    expect(r.stats(T).state).toBe('open');
  });

  it('refuses a NaN timestamp rather than poisoning every comparison', () => {
    const r = registry();
    expect(() => r.record({ target: T, ok: true, at: Number.NaN })).toThrow(/every window comparison false/);
  });

  it('refuses an outcome that is not an object', () => {
    const r = registry();
    expect(() => r.record(null as never)).toThrow(BreakerError);
  });
});

suite('the clock', () => {
  it('refuses a reading earlier than one already accepted', () => {
    const r = registry();
    r.record({ target: T, ok: true, at: 1000 });
    try {
      r.record({ target: T, ok: true, at: 999 });
      expect.unreachable('the rewound reading should have been refused');
    } catch (error) {
      expect((error as BreakerError).code).toBe('badClock');
      expect((error as BreakerError).message).toMatch(/Time went backwards/);
    }
  });

  it('accepts a repeated reading, since two events can share a millisecond', () => {
    const r = registry();
    r.record({ target: T, ok: true, at: 1000 });
    expect(() => r.record({ target: SIBLING, ok: true, at: 1000 })).not.toThrow();
  });

  it('refuses a clock that returns something other than a number', () => {
    const r = new Breakers({ breaker: TEST_OPTIONS, clock: () => 'now' as never });
    expect(() => r.allow(T)).toThrow(/finite millisecond count/);
  });

  it('uses a monotonic default clock', () => {
    const r = registry();
    expect(() => {
      r.allow(T);
      r.record({ target: T, ok: true });
      r.allow(T);
    }).not.toThrow();
  });
});

suite('construction', () => {
  it('refuses a clock that is not a function', () => {
    expect(() => new Breakers({ clock: 5 as never })).toThrow(/has to be a function/);
  });

  it('refuses an endpoint resolver that is not a function', () => {
    expect(() => new Breakers({ endpointOf: 'host' as never })).toThrow(/has to be a function from a target/);
  });

  it('refuses an unattributed policy it does not recognise', () => {
    expect(() => new Breakers({ unattributedPolicy: 'ignore' as never })).toThrow(/quarantine, provider, throw/);
  });

  it('refuses rules that are not an array', () => {
    expect(() => new Breakers({ rules: {} as never })).toThrow(/array of attribution rules/);
  });

  it('validates the breaker options it is given', () => {
    expect(() => new Breakers({ breaker: { failureRatio: 3 } })).toThrow(BreakerError);
  });

  it('applies custom rules to every recorded failure', () => {
    const rules: AttributionRule[] = [
      { name: 'houseTimeout', when: (s) => s.code === 'gpu_wedged', owner: 'provider', reason: 'gpuWedged' },
    ];
    const r = registry({ rules });
    for (let i = 0; i < 4; i++) r.record({ target: T, ok: false, signal: { code: 'gpu_wedged' }, at: i });
    expect(r.stats(T).state).toBe('open');
  });
});

suite('reporting', () => {
  it('breaks caller faults down by reason', () => {
    const r = registry();
    r.record({ target: T, ok: false, signal: { status: 400, code: 'context_length_exceeded' }, at: 0 });
    r.record({ target: T, ok: false, signal: { status: 400, code: 'context_length_exceeded' }, at: 1 });
    r.record({ target: T, ok: false, signal: { status: 400, code: 'invalid_image_format' }, at: 2 });
    expect(r.stats(T, 3).callerFaultsByReason).toEqual({
      context_length_exceeded: 2,
      invalid_image_format: 1,
    });
  });

  it('reports the age of the newest sample, so a frozen window is visible', () => {
    const r = registry();
    r.record({ target: T, ok: true, at: 100 });
    expect(r.stats(T, 5000).evidenceAgeMs).toBe(4900);
  });

  it('reports a null ratio when the window holds nothing at all', () => {
    const r = registry();
    expect(r.stats(T, 0).failureRatio).toBeNull();
  });

  it('counts an outcome recorded while open as late rather than as evidence', () => {
    const r = registry();
    const at = breakIt(r);
    r.record({ target: T, ok: true, at: at + 1 });
    const stats = r.stats(T);
    expect(stats.lateSettles).toBe(1);
    expect(stats.providerSuccesses).toBe(0);
    expect(stats.state).toBe('open');
  });

  it('resets one target without touching another', () => {
    const r = registry();
    breakIt(r);
    r.record({ target: SIBLING, ok: false, signal: { status: 400 }, at: 4 });
    r.reset(T);
    expect(r.stats(T, 5).state).toBe('closed');
    expect(r.stats(T, 5).callerFaults).toBe(0);
    expect(r.stats(SIBLING, 5).callerFaults).toBe(1);
  });

  it('resets everything when given no target', () => {
    const r = registry({ endpointOf: () => 'openai' });
    for (let i = 0; i < 4; i++) r.record({ target: T, ok: false, signal: { transport: 'dns' }, at: i });
    expect(r.allow(SIBLING, 5).allowed).toBe(false);
    r.reset();
    expect(r.allow(SIBLING, 6).allowed).toBe(true);
  });
});
