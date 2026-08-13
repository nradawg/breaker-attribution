/**
 * Each test here runs the same traffic through the obvious implementation and
 * through this one. The obvious implementation is not a straw man: counting any
 * non success, keying on a family derived from the model name, keeping the
 * window across a trip, and closing on the first success are all things real
 * breakers do.
 */
import { describe as suite, expect, it } from 'vitest';
import { Breakers } from '../src/index.js';
import { NaiveBreaker, TEST_OPTIONS } from './helpers.js';

const T = 'openai/gpt-4o';
const SIBLING = 'openai/gpt-4o-mini';

suite('the obvious breaker against this one', () => {
  it('opens against a healthy model when your own trimmer overflows the context', () => {
    const naive = new NaiveBreaker();
    const ours = new Breakers({ breaker: TEST_OPTIONS });
    for (let at = 0; at < 4; at++) {
      naive.record(T, false, at);
      ours.record({ target: T, ok: false, signal: { status: 400, code: 'context_length_exceeded' }, at });
    }
    expect(naive.allow(T, 4)).toBe(false);
    expect(ours.allow(T, 4).allowed).toBe(true);
  });

  it('opens against a healthy model when the key was rotated', () => {
    const naive = new NaiveBreaker();
    const ours = new Breakers({ breaker: TEST_OPTIONS });
    for (let at = 0; at < 4; at++) {
      naive.record(T, false, at);
      ours.record({ target: T, ok: false, signal: { status: 401 }, at });
    }
    expect(naive.allow(T, 4)).toBe(false);
    expect(ours.allow(T, 4).allowed).toBe(true);
  });

  it('opens against a healthy model when you are simply over your rate limit', () => {
    const naive = new NaiveBreaker();
    const ours = new Breakers({ breaker: TEST_OPTIONS });
    for (let at = 0; at < 4; at++) {
      naive.record(T, false, at);
      ours.record({ target: T, ok: false, signal: { status: 429, retryAfterMs: 1000 }, at });
    }
    expect(naive.allow(T, 4)).toBe(false);
    expect(ours.allow(T, 4).allowed).toBe(true);
  });

  it('takes down a sibling that was never called', () => {
    const naive = new NaiveBreaker();
    const ours = new Breakers({ breaker: TEST_OPTIONS, endpointOf: (t) => t.split('/')[0] ?? t });
    for (let at = 0; at < 4; at++) {
      naive.record(T, false, at);
      ours.record({ target: T, ok: false, signal: { status: 500 }, at });
    }
    expect(naive.allow(SIBLING, 4)).toBe(false);
    expect(ours.allow(SIBLING, 4).allowed).toBe(true);
  });

  it('closes on one trivial probe', () => {
    const naive = new NaiveBreaker();
    const ours = new Breakers({ breaker: TEST_OPTIONS });
    for (let at = 0; at < 4; at++) {
      naive.record(T, false, at);
      ours.record({ target: T, ok: false, signal: { status: 500 }, at });
    }
    naive.record(T, true, 110);
    expect(naive.state(T, 111)).toBe('closed');

    ours.allow(T, 103);
    ours.record({ target: T, ok: true, at: 104 });
    expect(ours.stats(T, 105).state).toBe('halfOpen');
  });

  it('lets a retry burst supply the whole recovery quorum', () => {
    const ours = new Breakers({ breaker: TEST_OPTIONS });
    for (let at = 0; at < 4; at++) ours.record({ target: T, ok: false, signal: { status: 500 }, at });
    ours.allow(T, 103);
    ours.record({ target: T, ok: true, at: 104 });
    // A client retrying three times in three milliseconds has made one
    // observation, and the second and third requests are refused.
    expect(ours.allow(T, 105).allowed).toBe(false);
    expect(ours.allow(T, 106).allowed).toBe(false);
    expect(ours.stats(T, 106).state).toBe('halfOpen');
  });

  it('reopens on the first failure after recovering, because the old window survived', () => {
    const naive = new NaiveBreaker();
    for (let at = 0; at < 4; at++) naive.record(T, false, at);
    naive.record(T, true, 110);
    naive.record(T, false, 120);
    expect(naive.state(T, 121)).toBe('open');

    const ours = new Breakers({ breaker: TEST_OPTIONS });
    for (let at = 0; at < 4; at++) ours.record({ target: T, ok: false, signal: { status: 500 }, at });
    ours.allow(T, 103);
    ours.record({ target: T, ok: true, at: 104 });
    ours.allow(T, 114);
    ours.record({ target: T, ok: true, at: 115 });
    expect(ours.stats(T, 115).state).toBe('closed');
    ours.record({ target: T, ok: false, signal: { status: 500 }, at: 120 });
    expect(ours.stats(T, 121).state).toBe('closed');
  });

  it('holds a breaker open forever when every retried request is malformed', () => {
    const naive = new NaiveBreaker();
    const ours = new Breakers({ breaker: TEST_OPTIONS });
    for (let at = 0; at < 4; at++) {
      naive.record(T, false, at);
      ours.record({ target: T, ok: false, signal: { status: 500 }, at });
    }
    // The retry queue is full of one badly encoded image. Every probe fails on
    // the caller's mistake, and the naive breaker reads each as another outage.
    let at = 110;
    let naiveReopened = 0;
    for (let i = 0; i < 5; i++) {
      naive.record(T, false, at);
      if (naive.state(T, at + 1) === 'open') naiveReopened++;
      ours.allow(T, at);
      ours.record({ target: T, ok: false, signal: { status: 400, code: 'image_parse_error' }, at: at + 1 });
      at += 120;
    }
    expect(naiveReopened).toBe(5);
    expect(ours.stats(T, at).state).toBe('halfOpen');
    expect(ours.stats(T, at).consecutiveTrips).toBe(1);
  });
});
