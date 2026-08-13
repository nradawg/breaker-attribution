/**
 * Deciding who broke the request, before anything is counted.
 *
 * A circuit breaker is a claim about the health of a dependency, so the only
 * outcomes that may feed it are the ones the dependency is responsible for. A
 * 400 for an image format this model never accepted, a 401 from a rotated key,
 * a 404 for a model name with a typo, and a context overflow your own trimmer
 * produced are all facts about the caller. Charging them to the model opens a
 * breaker against a provider that is answering perfectly, and the fallback then
 * answers plausibly forever because nothing ever contradicts it.
 *
 * Quota is a third owner rather than a shade of the first two. A 429 says the
 * provider is healthy and you are over your allowance, so it belongs to a
 * scheduler that slows down, not to a breaker that stops.
 *
 * Anything this file cannot place is reported as 'unknown'. It is not folded
 * into 'provider' on the theory that a failure is a failure, because that is
 * exactly the guess that turns one unrecognised error code into an outage.
 */
import { BreakerError, describe } from './errors.js';

export type FaultOwner = 'provider' | 'caller' | 'quota' | 'unknown';

/**
 * How far a provider fault reaches. 'model' touches this exact route only.
 * 'endpoint' means the shared host is implicated, so siblings behind it are
 * suspect too. Containment is the default and escalation needs evidence, never
 * the other way round.
 */
export type BlastRadius = 'model' | 'endpoint';

export type TransportFault = 'dns' | 'refused' | 'tls' | 'reset' | 'timeout';

/** Where the request died. A timeout means different things at each of these. */
export type TransportPhase = 'connect' | 'headers' | 'stream';

export interface FaultSignal {
  /** HTTP status, when the request reached the server. */
  status?: number;
  /** Provider error code, for example 'context_length_exceeded'. */
  code?: string;
  /** Provider error type, for example 'invalid_request_error'. */
  type?: string;
  /** Set when the request never produced a status. */
  transport?: TransportFault;
  /** Which stage the transport failure happened in. */
  phase?: TransportPhase;
  /** Retry-After translated to milliseconds, when the provider sent one. */
  retryAfterMs?: number;
}

export interface Attribution {
  owner: FaultOwner;
  /** Stable identifier for the specific cause, used for the per reason tallies. */
  reason: string;
  blast: BlastRadius;
  /** Which rule produced this, so a surprising attribution can be traced. */
  rule: string;
}

export interface AttributionRule {
  name: string;
  when(signal: FaultSignal): boolean;
  owner: FaultOwner;
  reason: string;
  blast?: BlastRadius;
}

/**
 * Codes that name a request the provider was right to refuse. Every one of
 * these is repaired by changing what you send, never by waiting.
 */
const CALLER_CODES = new Set([
  'context_length_exceeded',
  'string_above_max_length',
  'max_tokens_exceeded',
  'invalid_image_format',
  'unsupported_image_format',
  'image_parse_error',
  'invalid_schema',
  'unsupported_schema_keyword',
  'json_schema_unsupported',
  'invalid_tool_schema',
  'invalid_api_key',
  'permission_denied',
  'model_not_found',
  'invalid_prompt',
  'content_policy_violation',
]);

const PROVIDER_CODES = new Set([
  'overloaded_error',
  'server_error',
  'internal_error',
  'engine_overloaded',
  'service_unavailable',
]);

/**
 * Codes that name the shared front door rather than one model behind it. These
 * are the only codes allowed to widen the blast radius, because a gateway that
 * cannot reach any upstream is the one case where a sibling that was never
 * called really is unusable.
 */
const ENDPOINT_CODES = new Set([
  'gateway_error',
  'upstream_connect_error',
  'upstream_timeout',
  'bad_gateway',
]);

const QUOTA_CODES = new Set([
  'rate_limit_exceeded',
  'insufficient_quota',
  'billing_hard_limit_reached',
  'tokens_per_min_exceeded',
  'requests_per_min_exceeded',
  'concurrency_limit_exceeded',
]);

const TRANSPORT_FAULTS = new Set<TransportFault>(['dns', 'refused', 'tls', 'reset', 'timeout']);
const TRANSPORT_PHASES = new Set<TransportPhase>(['connect', 'headers', 'stream']);

function normalizeCode(code: string): string {
  return code.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/**
 * A signal has to be internally consistent before it can be classified. A
 * status and a transport failure together describe two different requests, and
 * guessing which one happened would decide the owner by coin flip.
 */
export function validateSignal(signal: FaultSignal): void {
  if (typeof signal !== 'object' || signal === null || Array.isArray(signal)) {
    throw new BreakerError(
      `The fault signal was ${describe(signal)}, but attribution needs an object with some combination of ` +
        'status, code, type, transport, phase, and retryAfterMs. Without one of those fields there is nothing ' +
        'to attribute the failure with, and the outcome would be quarantined as unknown. Pass a signal object, ' +
        'or set the fault owner yourself with the fault field.',
      'badOutcome',
    );
  }
  if (signal.status !== undefined) {
    if (!Number.isInteger(signal.status) || signal.status < 100 || signal.status > 599) {
      throw new BreakerError(
        `signal.status was ${describe(signal.status)}, which is not an HTTP status code. Attribution keys off ` +
          'the status class, so a value outside 100 to 599 would fall through to unknown and the outcome would ' +
          'count as evidence for nobody. Pass the real status, or leave it out and set signal.transport if the ' +
          'request never reached the server.',
        'badOutcome',
      );
    }
    if (signal.transport !== undefined) {
      throw new BreakerError(
        `This signal carries both status ${signal.status} and transport ${describe(signal.transport)}, which ` +
          'describe two different requests: one that got an answer from the server and one that never did. ' +
          'They attribute to different owners and often to different blast radii, so accepting both would make ' +
          'the choice arbitrary. Send status for a request the server answered, or transport for one it did not.',
        'badOutcome',
      );
    }
  }
  if (signal.transport !== undefined && !TRANSPORT_FAULTS.has(signal.transport)) {
    throw new BreakerError(
      `signal.transport was ${describe(signal.transport)}, which is not one of ${[...TRANSPORT_FAULTS].join(', ')}. ` +
        'Each of those attributes differently: a dns or refused failure implicates the whole host, while a reset ' +
        'mid response implicates one model. An unrecognised value would be quarantined as unknown and count as ' +
        'evidence for nobody. Map your transport error onto one of the listed values.',
      'badOutcome',
    );
  }
  if (signal.phase !== undefined && !TRANSPORT_PHASES.has(signal.phase)) {
    throw new BreakerError(
      `signal.phase was ${describe(signal.phase)}, which is not one of ${[...TRANSPORT_PHASES].join(', ')}. ` +
        'The phase is what separates a connect timeout, which is the provider, from a timeout after the first ' +
        'token, which this module refuses to attribute. Pass one of the listed phases, or leave it out.',
      'badOutcome',
    );
  }
  if (signal.phase !== undefined && signal.transport === undefined) {
    throw new BreakerError(
      `signal.phase was ${describe(signal.phase)} with no signal.transport. The phase only refines a transport ` +
        'failure: a connect timeout is the provider, while a timeout after the first token may simply be a long ' +
        'generation you asked for. On its own the phase attributes nothing. Add signal.transport, or drop the phase.',
      'badOutcome',
    );
  }
  if (
    signal.retryAfterMs !== undefined &&
    (typeof signal.retryAfterMs !== 'number' || !Number.isFinite(signal.retryAfterMs) || signal.retryAfterMs < 0)
  ) {
    throw new BreakerError(
      `signal.retryAfterMs was ${describe(signal.retryAfterMs)}, but it has to be a finite number of ` +
        'milliseconds that is zero or greater. Pass the parsed Retry-After header, or leave the field out.',
      'badOutcome',
    );
  }
  for (const field of ['code', 'type'] as const) {
    const value = signal[field];
    if (value !== undefined && typeof value !== 'string') {
      throw new BreakerError(
        `signal.${field} was ${describe(value)}, but it has to be a string. Provider error codes are matched ` +
          'exactly after lowercasing, so a non string can never match a rule and the failure would be ' +
          'quarantined as unknown. Pass the code as a string, or leave the field out.',
        'badOutcome',
      );
    }
  }
}

function fromTransport(signal: FaultSignal): Attribution | null {
  const { transport, phase } = signal;
  if (transport === undefined) return null;
  switch (transport) {
    case 'dns':
    case 'refused':
    case 'tls':
      // Nothing about the request was ever seen by a model. Whatever is wrong
      // is wrong for every model behind the same host.
      return { owner: 'provider', reason: `transport:${transport}`, blast: 'endpoint', rule: 'transport' };
    case 'reset':
      return {
        owner: 'provider',
        reason: 'transport:reset',
        blast: phase === 'connect' ? 'endpoint' : 'model',
        rule: 'transport',
      };
    case 'timeout':
      if (phase === 'connect') {
        return { owner: 'provider', reason: 'connectTimeout', blast: 'endpoint', rule: 'transport' };
      }
      if (phase === 'headers') {
        return { owner: 'provider', reason: 'headersTimeout', blast: 'model', rule: 'transport' };
      }
      // A timeout once tokens are flowing is genuinely ambiguous: the model may
      // be degraded, or you may have asked for more output than your deadline
      // allows. This module will not pick one, because picking 'provider' here
      // is how a breaker opens every time somebody raises max_tokens.
      return {
        owner: 'unknown',
        reason: phase === 'stream' ? 'timeoutAfterFirstToken' : 'timeoutPhaseUnknown',
        blast: 'model',
        rule: 'transport',
      };
  }
}

function fromCode(signal: FaultSignal): Attribution | null {
  const raw = signal.code ?? signal.type;
  if (raw === undefined) return null;
  const code = normalizeCode(raw);
  if (ENDPOINT_CODES.has(code)) {
    return { owner: 'provider', reason: code, blast: 'endpoint', rule: 'code' };
  }
  if (PROVIDER_CODES.has(code)) {
    return { owner: 'provider', reason: code, blast: 'model', rule: 'code' };
  }
  if (QUOTA_CODES.has(code)) {
    return { owner: 'quota', reason: code, blast: 'model', rule: 'code' };
  }
  if (CALLER_CODES.has(code)) {
    return { owner: 'caller', reason: code, blast: 'model', rule: 'code' };
  }
  // 'invalid_request_error' is the outer type on a great many provider errors
  // and always means the request as sent was not acceptable.
  if (code === 'invalid_request_error') {
    return { owner: 'caller', reason: 'invalidRequest', blast: 'model', rule: 'code' };
  }
  return null;
}

function fromStatus(signal: FaultSignal): Attribution | null {
  const status = signal.status;
  if (status === undefined) return null;
  if (status < 400) {
    // A failure the caller reported against a 2xx is a quality problem with the
    // body, not an availability problem with the route. Those belong in an eval
    // loop, where a wrong answer can be judged, and not in a breaker.
    return { owner: 'unknown', reason: 'nonErrorStatus', blast: 'model', rule: 'status' };
  }
  if (status === 408) return { owner: 'provider', reason: 'requestTimeout', blast: 'model', rule: 'status' };
  if (status === 402 || status === 429) {
    return { owner: 'quota', reason: status === 429 ? 'rateLimited' : 'billing', blast: 'model', rule: 'status' };
  }
  if (status === 401 || status === 403) {
    return { owner: 'caller', reason: 'auth', blast: 'model', rule: 'status' };
  }
  if (status === 404) return { owner: 'caller', reason: 'unknownModel', blast: 'model', rule: 'status' };
  if (status === 413) return { owner: 'caller', reason: 'payloadTooLarge', blast: 'model', rule: 'status' };
  if (status < 500) {
    return { owner: 'caller', reason: status === 422 ? 'unprocessable' : 'invalidRequest', blast: 'model', rule: 'status' };
  }
  // Every 5xx stays on this model. A 502 or a 503 often does mean the shared
  // gateway, but often does not, and widening on a maybe is how a breaker takes
  // out siblings that were answering the whole time. ENDPOINT_CODES is the
  // opt in for the cases where the provider actually said so.
  return { owner: 'provider', reason: `http${status}`, blast: 'model', rule: 'status' };
}

/**
 * Classify one failure. Custom rules run first so a caller can teach the module
 * their provider's proprietary codes without forking the built in tables.
 */
export function attribute(signal: FaultSignal, rules: readonly AttributionRule[] = []): Attribution {
  validateSignal(signal);
  for (const rule of rules) {
    if (rule.when(signal)) {
      return { owner: rule.owner, reason: rule.reason, blast: rule.blast ?? 'model', rule: rule.name };
    }
  }
  const found = fromTransport(signal) ?? fromCode(signal) ?? fromStatus(signal);
  if (found) return found;
  const empty = signal.status === undefined && signal.code === undefined && signal.type === undefined;
  return {
    owner: 'unknown',
    reason: empty ? 'noSignal' : 'unmatched',
    blast: 'model',
    rule: 'residual',
  };
}
