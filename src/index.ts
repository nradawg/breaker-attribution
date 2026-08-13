/**
 * breaker-attribution: a circuit breaker that works out whose fault a failure
 * was before it decides whether a model is unhealthy.
 *
 * The obvious breaker keeps one failure counter per model, increments it on any
 * non success, and opens when the count crosses a threshold. Four things go
 * wrong, and this module is organised around them:
 *
 *   CLIENT CAUSED REJECTIONS GET CHARGED TO THE MODEL. See attribution.ts, where
 *   every failure is assigned to provider, caller, quota, or nobody, and only
 *   provider faults are allowed near the decision.
 *
 *   THE WINDOW FREEZES WHILE OPEN. See breaker.ts, where tripping clears the
 *   evidence rather than preserving the counts that caused it.
 *
 *   ONE TRIVIAL PROBE CLOSES IT. See breaker.ts, where closing needs a quorum of
 *   probes separated in time, and a probe that failed because of the caller is
 *   wasted rather than failed.
 *
 *   A FAMILY KEY TAKES DOWN SIBLINGS. This file never parses a target string.
 *   Grouping exists only when you supply endpointOf, and only faults the
 *   provider itself scoped to the endpoint are allowed to widen.
 */
import { performance } from 'node:perf_hooks';
import {
  attribute,
  validateSignal,
  type Attribution,
  type AttributionRule,
  type BlastRadius,
  type FaultOwner,
  type FaultSignal,
} from './attribution.js';
import {
  Breaker,
  resolveOptions,
  type BreakerOptions,
  type BreakerState,
  type Decision,
  type Evidence,
  type Transition,
} from './breaker.js';
import { BreakerError, describe } from './errors.js';

export { BreakerError, type BreakerErrorCode } from './errors.js';
export {
  attribute,
  validateSignal,
  type Attribution,
  type AttributionRule,
  type BlastRadius,
  type FaultOwner,
  type FaultSignal,
  type TransportFault,
  type TransportPhase,
} from './attribution.js';
export {
  Breaker,
  DEFAULTS,
  resolveOptions,
  type BreakerOptions,
  type BreakerState,
  type Decision,
  type DecisionReason,
  type Evidence,
  type ResolvedBreakerOptions,
  type Transition,
} from './breaker.js';
export { RollingWindow } from './window.js';

/** What to do with a failure no rule could attribute. */
export type UnattributedPolicy =
  /** Count it for reporting only. It moves the breaker in neither direction. */
  | 'quarantine'
  /** Charge it to the provider. A deliberate guess, made by you rather than by this module. */
  | 'provider'
  /** Refuse the outcome so the missing rule surfaces immediately. */
  | 'throw';

export interface Outcome {
  /** Exact route key. Never parsed, never split, never matched by prefix. */
  target: string;
  ok: boolean;
  /** Structured description of the failure, for attribution. */
  signal?: FaultSignal;
  /** Attribution you have already made yourself. Mutually exclusive with signal. */
  fault?: { owner: FaultOwner; reason?: string; blast?: BlastRadius };
  /** Clock value for this outcome. Defaults to the registry clock. */
  at?: number;
}

export interface RouteDecision extends Decision {
  target: string;
  /** Which breaker produced the decision. */
  scope: 'model' | 'endpoint';
}

export interface RecordResult {
  target: string;
  /** null for a success, since there is nobody to blame. */
  attribution: Attribution | null;
  /** What the outcome was worth to this route's breaker. */
  evidence: Evidence;
  state: BreakerState;
  transition: Transition;
  endpoint: string | null;
  endpointState: BreakerState | null;
  endpointTransition: Transition | null;
}

export interface RouteStats {
  target: string;
  state: BreakerState;
  endpoint: string | null;
  endpointState: BreakerState | null;
  /** Successes inside the window. */
  providerSuccesses: number;
  /** Provider attributable failures inside the window. */
  providerFailures: number;
  /** null when the window holds nothing, which is not the same as zero. */
  failureRatio: number | null;
  /** Age of the newest sample ever pushed, so a frozen window is visible. */
  evidenceAgeMs: number | null;
  callerFaults: number;
  callerFaultsByReason: Record<string, number>;
  quotaEvents: number;
  unattributed: number;
  /** Share of recorded failures that a rule could place. null when none failed. */
  attributionCoverage: number | null;
  consecutiveTrips: number;
  openUntilMs: number | null;
  probeSuccesses: number;
  abandonedProbes: number;
  lateSettles: number;
  droppedSamples: number;
}

export interface RegistryOptions {
  /** Must be monotonic. Defaults to performance.now(). */
  clock?: () => number;
  /** Maps a target to the shared host behind it. Omit to disable grouping entirely. */
  endpointOf?: (target: string) => string;
  breaker?: BreakerOptions;
  endpointBreaker?: BreakerOptions;
  /** Consulted before the built in tables, so proprietary codes can be taught. */
  rules?: readonly AttributionRule[];
  unattributedPolicy?: UnattributedPolicy;
}

interface Entry {
  target: string;
  endpoint: string | null;
  breaker: Breaker;
  failures: number;
  attributed: number;
  callerFaults: number;
  callerByReason: Map<string, number>;
  quota: number;
  unattributed: number;
}

const POLICIES = new Set<UnattributedPolicy>(['quarantine', 'provider', 'throw']);

/** Case and spacing are collapsed only to detect collisions, never to look targets up. */
function collapse(target: string): string {
  return target.trim().toLowerCase().replace(/\s+/g, ' ');
}

export class Breakers {
  private readonly clock: () => number;
  private readonly endpointOf: ((target: string) => string) | null;
  private readonly rules: readonly AttributionRule[];
  private readonly policy: UnattributedPolicy;
  private readonly modelOptions: ReturnType<typeof resolveOptions>;
  private readonly endpointOptions: ReturnType<typeof resolveOptions>;
  private readonly entries = new Map<string, Entry>();
  private readonly collapsed = new Map<string, string>();
  private readonly endpoints = new Map<string, Breaker>();
  private lastAt = Number.NEGATIVE_INFINITY;

  constructor(options: RegistryOptions = {}) {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new BreakerError(
        `Breakers was constructed with ${describe(options)}, but an options object is required. Pass an object, ` +
          'or omit the argument to accept every default.',
        'badConfig',
      );
    }
    if (options.clock !== undefined && typeof options.clock !== 'function') {
      throw new BreakerError(
        `clock was ${describe(options.clock)}, but it has to be a function returning a number of milliseconds. ` +
          'Every window and every open deadline is measured against it. Pass a function, or omit it to use ' +
          'performance.now().',
        'badConfig',
      );
    }
    if (options.endpointOf !== undefined && typeof options.endpointOf !== 'function') {
      throw new BreakerError(
        `endpointOf was ${describe(options.endpointOf)}, but it has to be a function from a target to the name ` +
          'of the shared host behind it. Omitting it disables endpoint grouping, which is safe: model scoped ' +
          'faults never reach siblings either way.',
        'badConfig',
      );
    }
    if (options.unattributedPolicy !== undefined && !POLICIES.has(options.unattributedPolicy)) {
      throw new BreakerError(
        `unattributedPolicy was ${describe(options.unattributedPolicy)}, but it has to be one of ` +
          `${[...POLICIES].join(', ')}. This is the one place where guessing is allowed, and it has to be your ` +
          'guess: quarantine keeps unplaceable failures out of the decision, provider charges them to the route, ' +
          'and throw surfaces the missing rule at the call site.',
        'badConfig',
      );
    }
    if (options.rules !== undefined && !Array.isArray(options.rules)) {
      throw new BreakerError(
        `rules was ${describe(options.rules)}, but it has to be an array of attribution rules. Pass an array, ` +
          'or omit it to use the built in tables alone.',
        'badConfig',
      );
    }
    this.clock = options.clock ?? (() => performance.now());
    this.endpointOf = options.endpointOf ?? null;
    this.rules = options.rules ?? [];
    this.policy = options.unattributedPolicy ?? 'quarantine';
    this.modelOptions = resolveOptions(options.breaker);
    this.endpointOptions = resolveOptions(options.endpointBreaker ?? options.breaker);
  }

  /** Every target that has been seen, in first use order. */
  targets(): string[] {
    return [...this.entries.keys()];
  }

  allow(target: string, at?: number): RouteDecision {
    const now = this.stamp(at);
    const entry = this.entry(target);
    const endpoint = this.endpointBreaker(entry);

    endpoint?.advance(now);
    entry.breaker.advance(now);

    const endpointDecision = endpoint ? endpoint.peek(now) : null;
    if (endpointDecision && !endpointDecision.allowed) {
      return { ...endpointDecision, target: entry.target, scope: 'endpoint' };
    }
    const modelDecision = entry.breaker.peek(now);
    if (!modelDecision.allowed) {
      return { ...modelDecision, target: entry.target, scope: 'model' };
    }
    // Both said yes, so any probe slots they offered are now taken. Claiming
    // them before this point would strand a probe on the endpoint whenever the
    // model breaker turned out to be the one saying no.
    if (endpointDecision?.reason === 'probe') endpoint?.admit(now);
    if (modelDecision.reason === 'probe') entry.breaker.admit(now);
    const probing = modelDecision.reason === 'probe' || endpointDecision?.reason === 'probe';
    return {
      allowed: true,
      state: modelDecision.state,
      reason: probing ? 'probe' : 'closed',
      retryAtMs: null,
      target: entry.target,
      scope: modelDecision.reason === 'probe' || !probing ? 'model' : 'endpoint',
    };
  }

  record(outcome: Outcome): RecordResult {
    this.validateOutcome(outcome);
    const now = this.stamp(outcome.at);
    const entry = this.entry(outcome.target);
    const endpoint = this.endpointBreaker(entry);

    const attribution = outcome.ok ? null : this.classify(outcome, entry);
    if (attribution) this.tally(entry, attribution);

    const modelEvidence = this.evidenceFor(attribution, 'model');
    const endpointEvidence = this.evidenceFor(attribution, 'endpoint');

    endpoint?.advance(now);
    entry.breaker.advance(now);
    const endpointTransition = endpoint ? endpoint.settle(now, endpointEvidence) : null;
    const transition = entry.breaker.settle(now, modelEvidence);

    return {
      target: entry.target,
      attribution,
      evidence: modelEvidence,
      state: entry.breaker.state,
      transition,
      endpoint: entry.endpoint,
      endpointState: endpoint ? endpoint.state : null,
      endpointTransition,
    };
  }

  stats(target: string, at?: number): RouteStats {
    const entry = this.entry(target);
    const now = at ?? this.lastAt;
    const endpoint = this.endpointBreaker(entry);
    const evidence = entry.breaker.evidence;
    const total = evidence.successes + evidence.failures;
    return {
      target: entry.target,
      state: entry.breaker.state,
      endpoint: entry.endpoint,
      endpointState: endpoint ? endpoint.state : null,
      providerSuccesses: evidence.successes,
      providerFailures: evidence.failures,
      failureRatio: total === 0 ? null : evidence.failures / total,
      evidenceAgeMs: evidence.lastAt === null || !Number.isFinite(now) ? null : now - evidence.lastAt,
      callerFaults: entry.callerFaults,
      callerFaultsByReason: Object.fromEntries(entry.callerByReason),
      quotaEvents: entry.quota,
      unattributed: entry.unattributed,
      attributionCoverage: entry.failures === 0 ? null : entry.attributed / entry.failures,
      consecutiveTrips: entry.breaker.consecutiveTrips,
      openUntilMs: entry.breaker.openUntilMs,
      probeSuccesses: entry.breaker.probeSuccesses,
      abandonedProbes: entry.breaker.abandonedProbes,
      lateSettles: entry.breaker.lateSettles,
      droppedSamples: evidence.overflowed,
    };
  }

  /** Clear one target, or everything when no target is given. Endpoints are cleared too. */
  reset(target?: string): void {
    if (target === undefined) {
      for (const entry of this.entries.values()) entry.breaker.reset();
      for (const breaker of this.endpoints.values()) breaker.reset();
      return;
    }
    const entry = this.entry(target);
    entry.breaker.reset();
    entry.failures = 0;
    entry.attributed = 0;
    entry.callerFaults = 0;
    entry.callerByReason.clear();
    entry.quota = 0;
    entry.unattributed = 0;
  }

  private classify(outcome: Outcome, entry: Entry): Attribution {
    if (outcome.fault) {
      const { owner, reason, blast } = outcome.fault;
      if (owner !== 'provider' && owner !== 'caller' && owner !== 'quota' && owner !== 'unknown') {
        throw new BreakerError(
          `fault.owner was ${describe(owner)}, but it has to be provider, caller, quota, or unknown. Only ` +
            'provider faults move a breaker, so an unrecognised owner would silently drop the outcome out of ' +
            'the decision entirely. Pick one of the four owners.',
          'badOutcome',
        );
      }
      return { owner, reason: reason ?? 'explicit', blast: blast ?? 'model', rule: 'explicit' };
    }
    const signal = outcome.signal ?? {};
    const found = attribute(signal, this.rules);
    if (found.owner !== 'unknown') return found;
    if (this.policy === 'throw') {
      throw new BreakerError(
        `A failure on ${JSON.stringify(entry.target)} could not be attributed: ${JSON.stringify(signal)} ` +
          `matched no rule and resolved to ${found.reason}. Guessing here is what opens a breaker against a ` +
          'healthy model, so this registry refuses instead. Add an entry to rules that recognises this signal, ' +
          'pass fault with the owner you have decided on, or set unattributedPolicy to quarantine to keep ' +
          'unplaceable failures out of the decision and visible in stats.',
        'unattributable',
      );
    }
    if (this.policy === 'provider') {
      return { ...found, owner: 'provider', rule: 'unattributedPolicy' };
    }
    return found;
  }

  private tally(entry: Entry, attribution: Attribution): void {
    entry.failures++;
    if (attribution.owner === 'unknown') {
      entry.unattributed++;
      return;
    }
    entry.attributed++;
    if (attribution.owner === 'caller') {
      entry.callerFaults++;
      entry.callerByReason.set(attribution.reason, (entry.callerByReason.get(attribution.reason) ?? 0) + 1);
    } else if (attribution.owner === 'quota') {
      entry.quota++;
    }
  }

  private evidenceFor(attribution: Attribution | null, scope: 'model' | 'endpoint'): Evidence {
    if (attribution === null) return 'success';
    if (attribution.owner !== 'provider') return 'wasted';
    // A model scoped provider fault makes this route unusable but says nothing
    // about the host, so it must not reach the siblings behind it.
    if (scope === 'endpoint' && attribution.blast !== 'endpoint') return 'wasted';
    return 'fault';
  }

  private endpointBreaker(entry: Entry): Breaker | null {
    if (entry.endpoint === null) return null;
    let breaker = this.endpoints.get(entry.endpoint);
    if (!breaker) {
      breaker = new Breaker(this.endpointOptions);
      this.endpoints.set(entry.endpoint, breaker);
    }
    return breaker;
  }

  private entry(target: string): Entry {
    if (typeof target !== 'string') {
      throw new BreakerError(
        `target was ${describe(target)}, but it has to be a string naming one exact route. Targets are used as ` +
          'opaque keys and are never parsed, so this module cannot derive one for you. Pass the route key.',
        'badOutcome',
      );
    }
    const existing = this.entries.get(target);
    if (existing) return existing;
    if (target.trim() === '') {
      throw new BreakerError(
        'target was empty or contained only whitespace, which cannot identify a route. Every breaker is keyed ' +
          'on the exact string you pass, so an empty key would collect the traffic of every route that forgot ' +
          'to supply one. Pass a non empty route key.',
        'badOutcome',
      );
    }
    if (target !== target.trim()) {
      throw new BreakerError(
        `target ${JSON.stringify(target)} has leading or trailing whitespace. Keys are compared exactly, so ` +
          'this would open a second breaker alongside the trimmed spelling and each would see part of the ' +
          'traffic, halving the evidence behind both. Trim the target before passing it.',
        'badOutcome',
      );
    }
    const key = collapse(target);
    const clash = this.collapsed.get(key);
    if (clash !== undefined && clash !== target) {
      throw new BreakerError(
        `target ${JSON.stringify(target)} differs from ${JSON.stringify(clash)} only by case or internal ` +
          'spacing, so the two name one route twice. Each would accumulate its own window and neither would ' +
          'reach the throughput floor, which means a route failing every request could stay closed forever. ' +
          'Pick one spelling and use it everywhere.',
        'ambiguousTarget',
      );
    }
    let endpoint: string | null = null;
    if (this.endpointOf) {
      const resolved = this.endpointOf(target);
      if (typeof resolved !== 'string' || resolved.trim() === '') {
        throw new BreakerError(
          `endpointOf(${JSON.stringify(target)}) returned ${describe(resolved)}, but it has to return a non ` +
            'empty string naming the shared host. An endpoint breaker is consulted for every request on this ' +
            'target, so an unusable name would make the grouping silently inconsistent. Return a host name, or ' +
            'omit endpointOf to disable grouping.',
          'badConfig',
        );
      }
      endpoint = resolved.trim();
    }
    const entry: Entry = {
      target,
      endpoint,
      breaker: new Breaker(this.modelOptions),
      failures: 0,
      attributed: 0,
      callerFaults: 0,
      callerByReason: new Map(),
      quota: 0,
      unattributed: 0,
    };
    this.entries.set(target, entry);
    this.collapsed.set(key, target);
    return entry;
  }

  private validateOutcome(outcome: Outcome): void {
    if (typeof outcome !== 'object' || outcome === null || Array.isArray(outcome)) {
      throw new BreakerError(
        `record() was given ${describe(outcome)}, but it needs an outcome object with at least target and ok. ` +
          'Pass { target, ok }, plus signal or fault when ok is false.',
        'badOutcome',
      );
    }
    if (typeof outcome.ok !== 'boolean') {
      throw new BreakerError(
        `outcome.ok was ${describe(outcome.ok)}, but it has to be a boolean. It decides whether this outcome is ` +
          'evidence of health or the start of an attribution, and a truthy string would make every failure read ' +
          'as a success. Pass true or false.',
        'badOutcome',
      );
    }
    if (outcome.ok && (outcome.signal !== undefined || outcome.fault !== undefined)) {
      throw new BreakerError(
        'This outcome has ok set to true and also carries a fault. A successful request has nobody to blame, so ' +
          'one of the two is wrong and accepting either reading would put a guess into the evidence. Set ok to ' +
          'false if the request failed, or drop the signal and fault fields if it succeeded.',
        'badOutcome',
      );
    }
    if (outcome.signal !== undefined && outcome.fault !== undefined) {
      throw new BreakerError(
        'This outcome carries both signal and fault. signal asks this module to attribute the failure and fault ' +
          'states an attribution you already made, and when they disagree there is no principled way to pick a ' +
          'winner. Pass signal to have it classified, or fault to classify it yourself.',
        'badOutcome',
      );
    }
    if (outcome.signal !== undefined) validateSignal(outcome.signal);
    if (outcome.at !== undefined && (typeof outcome.at !== 'number' || !Number.isFinite(outcome.at))) {
      throw new BreakerError(
        `outcome.at was ${describe(outcome.at)}, but it has to be a finite number on the same clock the ` +
          'registry uses. A NaN would make every window comparison false, so nothing would ever age out and ' +
          'nothing would ever trip. Pass a finite timestamp, or leave it out to use the registry clock.',
        'badOutcome',
      );
    }
  }

  /**
   * All timestamps funnel through here. A rewound clock is refused rather than
   * absorbed: the window would then hold samples that have already aged out, and
   * an open deadline computed from the old reading can land in the past, which
   * turns a backoff into an immediate retry.
   */
  private stamp(at: number | undefined): number {
    const now = at === undefined ? this.clock() : at;
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new BreakerError(
        `The clock returned ${describe(now)}, but every window and deadline in this module is arithmetic on ` +
          'that number. A non finite reading makes every comparison false, so no sample would age out and no ' +
          'breaker would ever leave open. Return a finite millisecond count.',
        'badClock',
      );
    }
    if (now < this.lastAt) {
      throw new BreakerError(
        `Time went backwards: ${now} arrived after ${this.lastAt} had already been accepted. The sliding window ` +
          'and the open deadline are both differences between readings, so a rewind silently widens the window ' +
          'and can put a deadline in the past. Use a monotonic clock such as performance.now(), which is the ' +
          'default, rather than Date.now(), which moves when the system clock is corrected.',
        'badClock',
      );
    }
    this.lastAt = now;
    return now;
  }
}
