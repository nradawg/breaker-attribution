import { describe as suite, expect, it } from 'vitest';
import { BreakerError, attribute, validateSignal, type AttributionRule } from '../src/index.js';

suite('client caused rejections belong to the caller', () => {
  it('charges a context overflow to the caller, not the model', () => {
    const a = attribute({ status: 400, code: 'context_length_exceeded' });
    expect(a.owner).toBe('caller');
    expect(a.reason).toBe('context_length_exceeded');
  });

  it('charges a refused image format to the caller', () => {
    expect(attribute({ status: 400, code: 'unsupported_image_format' }).owner).toBe('caller');
  });

  it('charges a refused schema keyword to the caller', () => {
    expect(attribute({ status: 400, code: 'unsupported_schema_keyword' }).owner).toBe('caller');
  });

  it('charges a rotated key to the caller rather than the provider', () => {
    expect(attribute({ status: 401 }).owner).toBe('caller');
    expect(attribute({ status: 401 }).reason).toBe('auth');
  });

  it('charges a misspelled model name to the caller', () => {
    const a = attribute({ status: 404 });
    expect(a.owner).toBe('caller');
    expect(a.reason).toBe('unknownModel');
  });

  it('charges an oversized payload to the caller', () => {
    expect(attribute({ status: 413 }).reason).toBe('payloadTooLarge');
  });

  it('treats a bare 400 and a 422 as caller faults with distinct reasons', () => {
    expect(attribute({ status: 400 }).reason).toBe('invalidRequest');
    expect(attribute({ status: 422 }).reason).toBe('unprocessable');
  });

  it('treats an unmapped 4xx as a caller fault', () => {
    const a = attribute({ status: 418 });
    expect(a.owner).toBe('caller');
  });
});

suite('quota is a third owner, not a shade of provider', () => {
  it('classifies 429 as quota', () => {
    const a = attribute({ status: 429, retryAfterMs: 2000 });
    expect(a.owner).toBe('quota');
    expect(a.reason).toBe('rateLimited');
  });

  it('classifies a billing status as quota', () => {
    expect(attribute({ status: 402 }).owner).toBe('quota');
  });

  it('classifies a rate limit code as quota even without a status', () => {
    expect(attribute({ code: 'rate_limit_exceeded' }).owner).toBe('quota');
  });
});

suite('provider faults, and how far they reach', () => {
  it('classifies a 500 as a provider fault scoped to this model', () => {
    const a = attribute({ status: 500 });
    expect(a.owner).toBe('provider');
    expect(a.blast).toBe('model');
  });

  it('keeps a 503 scoped to this model, because widening on a maybe takes out siblings', () => {
    expect(attribute({ status: 503 }).blast).toBe('model');
  });

  it('widens only when the provider names the gateway', () => {
    const a = attribute({ status: 503, code: 'upstream_connect_error' });
    expect(a.owner).toBe('provider');
    expect(a.blast).toBe('endpoint');
  });

  it('classifies an unmapped 5xx as a provider fault', () => {
    expect(attribute({ status: 599 }).owner).toBe('provider');
    expect(attribute({ status: 599 }).reason).toBe('http599');
  });

  it('classifies 408 as a provider side timeout', () => {
    expect(attribute({ status: 408 }).reason).toBe('requestTimeout');
  });
});

suite('transport failures', () => {
  it('treats dns, refused, and tls as host wide', () => {
    for (const transport of ['dns', 'refused', 'tls'] as const) {
      const a = attribute({ transport });
      expect(a.owner).toBe('provider');
      expect(a.blast).toBe('endpoint');
    }
  });

  it('scopes a reset by the phase it happened in', () => {
    expect(attribute({ transport: 'reset', phase: 'connect' }).blast).toBe('endpoint');
    expect(attribute({ transport: 'reset', phase: 'stream' }).blast).toBe('model');
  });

  it('attributes a connect timeout to the provider', () => {
    const a = attribute({ transport: 'timeout', phase: 'connect' });
    expect(a.owner).toBe('provider');
    expect(a.reason).toBe('connectTimeout');
  });

  it('attributes a headers timeout to the model', () => {
    const a = attribute({ transport: 'timeout', phase: 'headers' });
    expect(a.owner).toBe('provider');
    expect(a.blast).toBe('model');
  });

  it('refuses to attribute a timeout that happened after the first token', () => {
    const a = attribute({ transport: 'timeout', phase: 'stream' });
    expect(a.owner).toBe('unknown');
    expect(a.reason).toBe('timeoutAfterFirstToken');
  });

  it('refuses to attribute a timeout with no phase', () => {
    expect(attribute({ transport: 'timeout' }).owner).toBe('unknown');
    expect(attribute({ transport: 'timeout' }).reason).toBe('timeoutPhaseUnknown');
  });
});

suite('the residual is unknown, never provider', () => {
  it('leaves a failure with no signal unattributed', () => {
    const a = attribute({});
    expect(a.owner).toBe('unknown');
    expect(a.reason).toBe('noSignal');
  });

  it('leaves a failure reported against a 2xx unattributed', () => {
    const a = attribute({ status: 200 });
    expect(a.owner).toBe('unknown');
    expect(a.reason).toBe('nonErrorStatus');
  });

  it('leaves an unrecognised code with no status unattributed', () => {
    const a = attribute({ code: 'flarn_overflow' });
    expect(a.owner).toBe('unknown');
    expect(a.reason).toBe('unmatched');
  });
});

suite('rule precedence', () => {
  it('lets a specific code beat the status class', () => {
    // A gateway that rewrites a rejected request into a 503 would otherwise
    // charge the caller's mistake to the provider.
    const a = attribute({ status: 503, code: 'context_length_exceeded' });
    expect(a.owner).toBe('caller');
  });

  it('runs custom rules before every built in table', () => {
    const rules: AttributionRule[] = [
      { name: 'vendorImage', when: (s) => s.code === 'IMG_9001', owner: 'caller', reason: 'vendorImage' },
    ];
    const a = attribute({ status: 500, code: 'IMG_9001' }, rules);
    expect(a.owner).toBe('caller');
    expect(a.rule).toBe('vendorImage');
  });

  it('normalises case and separators before matching a code', () => {
    expect(attribute({ code: 'Context-Length-Exceeded' }).owner).toBe('caller');
  });

  it('falls back to the type field when there is no code', () => {
    expect(attribute({ status: 500, type: 'invalid_request_error' }).owner).toBe('caller');
  });
});

suite('signals that describe two different requests are refused', () => {
  it('rejects a status and a transport failure together', () => {
    expect(() => validateSignal({ status: 500, transport: 'dns' })).toThrow(BreakerError);
    try {
      validateSignal({ status: 500, transport: 'dns' });
    } catch (error) {
      expect((error as BreakerError).code).toBe('badOutcome');
      expect((error as BreakerError).message).toMatch(/two different requests/);
    }
  });

  it('rejects a phase with no transport', () => {
    expect(() => validateSignal({ phase: 'stream' })).toThrow(/only refines a transport failure/);
  });

  it('rejects a status outside the HTTP range', () => {
    expect(() => validateSignal({ status: 999 })).toThrow(/not an HTTP status code/);
    expect(() => validateSignal({ status: 42 })).toThrow(BreakerError);
  });

  it('rejects a negative Retry-After', () => {
    expect(() => validateSignal({ retryAfterMs: -1 })).toThrow(BreakerError);
  });

  it('rejects a transport value it does not recognise', () => {
    expect(() => validateSignal({ transport: 'wobble' as never })).toThrow(/dns, refused, tls, reset, timeout/);
  });

  it('rejects a non string code', () => {
    expect(() => validateSignal({ code: 500 as never })).toThrow(/has to be a string/);
  });

  it('rejects a signal that is not an object', () => {
    expect(() => validateSignal(null as never)).toThrow(BreakerError);
    expect(() => validateSignal([] as never)).toThrow(BreakerError);
  });
});
