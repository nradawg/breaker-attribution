import { describe as suite, expect, it } from 'vitest';
import { RollingWindow } from '../src/index.js';

suite('RollingWindow', () => {
  it('counts successes and failures separately', () => {
    const w = new RollingWindow(1000, 16);
    w.push(0, true);
    w.push(1, false);
    w.push(2, false);
    expect(w.successes).toBe(1);
    expect(w.failures).toBe(2);
    expect(w.size).toBe(3);
  });

  it('drops a sample at exactly the window edge and keeps one just inside', () => {
    const w = new RollingWindow(1000, 16);
    w.push(0, false);
    w.prune(999);
    expect(w.size).toBe(1);
    w.prune(1000);
    expect(w.size).toBe(0);
    expect(w.failures).toBe(0);
  });

  it('slides rather than resetting, so failures straddling a boundary all count', () => {
    // A fixed bucket that resets every windowMs would show three here and stay
    // closed, which is how twice the threshold slips through unnoticed.
    const w = new RollingWindow(1000, 64);
    for (const at of [900, 950, 999, 1001, 1050, 1100]) w.push(at, false);
    w.prune(1100);
    expect(w.failures).toBe(6);
  });

  it('ages samples out one at a time as the window moves', () => {
    const w = new RollingWindow(100, 16);
    w.push(0, false);
    w.push(50, false);
    w.push(120, true);
    w.prune(120);
    expect(w.failures).toBe(1);
    expect(w.successes).toBe(1);
    expect(w.oldestAt).toBe(50);
  });

  it('drops the oldest sample when the ring is full and reports the loss', () => {
    const w = new RollingWindow(10_000, 3);
    w.push(1, false);
    w.push(2, true);
    w.push(3, true);
    w.push(4, true);
    expect(w.size).toBe(3);
    expect(w.failures).toBe(0);
    expect(w.overflowed).toBe(1);
  });

  it('wraps the ring correctly across many pushes', () => {
    const w = new RollingWindow(10_000, 4);
    for (let i = 0; i < 40; i++) w.push(i, i % 2 === 0);
    expect(w.size).toBe(4);
    expect(w.successes + w.failures).toBe(4);
    expect(w.oldestAt).toBe(36);
  });

  it('clears the counts but remembers when it last saw traffic', () => {
    const w = new RollingWindow(1000, 16);
    w.push(10, false);
    w.push(20, false);
    w.clear();
    expect(w.size).toBe(0);
    expect(w.failures).toBe(0);
    expect(w.lastPushedAt).toBe(20);
  });

  it('reports no oldest sample when it is empty', () => {
    const w = new RollingWindow(1000, 4);
    expect(w.oldestAt).toBeNull();
    expect(w.lastPushedAt).toBeNull();
  });

  it('prunes on push, so a burst after a long idle period does not inherit old counts', () => {
    const w = new RollingWindow(100, 16);
    w.push(0, false);
    w.push(1, false);
    w.push(5000, false);
    expect(w.failures).toBe(1);
    expect(w.size).toBe(1);
  });
});
