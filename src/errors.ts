/**
 * Every refusal in this module carries a code so callers can branch without
 * matching on prose, and a message that says what was wrong, why it changes the
 * decision this module exists to make, and what to do instead.
 */
export type BreakerErrorCode =
  /** An option was missing, out of range, or self contradictory. */
  | 'badConfig'
  /** A recorded outcome was malformed or claimed two things at once. */
  | 'badOutcome'
  /** A timestamp arrived earlier than one already accepted. */
  | 'badClock'
  /** Two target strings differ only by case or spacing, so they name one route twice. */
  | 'ambiguousTarget'
  /** A failure could not be attributed and the policy is to refuse rather than guess. */
  | 'unattributable';

export class BreakerError extends Error {
  constructor(
    message: string,
    readonly code: BreakerErrorCode,
  ) {
    super(message);
    this.name = 'BreakerError';
  }
}

/** A readable rendering of an unexpected value, for use inside a refusal. */
export function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'function') return 'a function';
  if (typeof value === 'object') return value.constructor?.name ?? 'an object';
  return typeof value;
}
