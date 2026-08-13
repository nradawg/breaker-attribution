# breaker-attribution

Stop sending traffic to a model that is actually broken, and not to one that merely refused a request you should not have sent.

```ts
import { Breakers } from 'breaker-attribution';

const breakers = new Breakers({
  breaker: { windowMs: 60_000, minimumThroughput: 20, failureRatio: 0.5 },
  endpointOf: (target) => target.split('/')[0] ?? target, // optional shared host grouping
});

const target = 'openai/gpt-4o';
const decision = breakers.allow(target);
if (!decision.allowed) {
  // decision.scope says whether the model or the whole host is out,
  // and decision.retryAtMs says when it is worth asking again.
  return useFallback(decision);
}

try {
  const reply = await call(target, request);
  breakers.record({ target, ok: true });
  return reply;
} catch (error) {
  breakers.record({
    target,
    ok: false,
    signal: { status: error.status, code: error.code },
  });
  throw error;
}
```

## A failure counter counts your bugs too

The short version of this module is four lines: increment a counter per model on any non success, open when it crosses a threshold in a rolling window. It works until the first request that fails for a reason the provider had nothing to do with.

- An image in a format this model will not accept. 400.
- A JSON Schema keyword this model refuses. 400.
- A key that was rotated an hour ago. 401.
- A model name with a typo in it. 404.
- A context overflow that your own trimmer produced. 400, and the most common of the four.

Every one of those is a fact about the caller. Counted as model health, five of them open a breaker against a provider that is answering every request correctly, and traffic pins to a fallback that keeps returning plausible answers. Nothing ever contradicts it, because the healthy model now receives no traffic to contradict it with.

So `record()` does not take a boolean and a counter. It takes a signal, and `attribute()` assigns an owner before anything is counted:

| owner | means | effect on the breaker |
| --- | --- | --- |
| `provider` | the route failed to answer | counts toward opening |
| `caller` | the request was not one this route accepts | counted and reported, never used |
| `quota` | you are over your allowance | counted and reported, never used |
| `unknown` | no rule placed it | quarantined by default |

A caller fault is not evidence of sickness. It is also not evidence of health, so it does not go in the denominator either: it is left out of the window entirely. That distinction has teeth. Ninety eight rejected images and two 500s is a two percent failure rate if the rejections count, and a hundred percent failure rate on a sample of two if they do not. Neither number opens the breaker at the default settings, but only one of them is true.

## Quota is not a health signal

A 429 says the provider is fine and you asked for too much. Opening a breaker on it moves your traffic to a fallback that will also rate limit you, one request later, while the original model sits idle waiting out a window that never refills. Rate limits belong to whatever decides how fast to send, not to the thing that decides whether to send at all. They are recorded, tallied in `stats().quotaEvents`, and kept away from the decision.

## What it refuses to classify

A timeout during the response stream could be a degraded model or a long generation you asked for. There is no way to tell from the signal, so `attribute()` returns `unknown` rather than picking. The same goes for any code the tables do not recognise.

Three things can then happen, and you choose which:

- `quarantine` (the default) counts it, exposes it in `stats().unattributed` and `stats().attributionCoverage`, and lets it move the breaker in neither direction.
- `provider` charges it to the route. That is a guess, and the point is that it is yours.
- `throw` refuses the outcome, so the missing rule surfaces at the call site instead of six weeks later during an incident.

Coverage is reported for a reason. A rule table that has gone stale against a provider's new error codes looks exactly like a quiet system until the day it matters, and `attributionCoverage` falling from 1 to 0.4 is the warning.

## The window freezes at the worst possible moment

Attribution fixes what gets counted. The arithmetic around the counting is a separate bug, and it is the one that decides whether a breaker ever recovers.

While a breaker is open the route gets no traffic. A rolling window that survives the trip therefore holds exactly the counts that justified it, unchanged, for as long as the breaker stays open. The first probe lands in a window that already satisfies the trip condition, so the breaker reopens no matter what the probe returned. Implementations that appear to work here are usually relying on `windowMs` being shorter than `openMs`, which means recovery quietly depends on a config relationship nobody wrote down.

Tripping clears the window. Recovery then depends on the probes and on nothing else, and a freshly closed breaker starts from no evidence rather than from the evidence of the outage it just left. One failure after recovery is one failure, not the sixth.

## One success is a sample of one

The other half of the recovery bug is closing too easily. The first request to arrive after an outage is frequently the cheapest one in the queue, and a client that retried three times in six milliseconds supplies three successes that are really one observation.

Half open here admits one probe at a time and requires a quorum of `halfOpenSuccesses`, each separated by at least `probeIntervalMs`. A second request arriving during the gap is refused with `reason: 'probeCooldown'` rather than counted. A probe that is admitted and never recorded is treated as failed after `probeTimeoutMs`, because otherwise one dropped request holds half open forever and no further probe is ever admitted.

A probe that fails because of the caller is wasted, not failed. If the retry queue is full of one badly encoded image, every probe fails on that image, and a breaker that reads each one as another outage stays open against a healthy provider indefinitely. Here the probe slot is simply released and the next request takes it.

Each real reopen multiplies the wait by `backoffFactor` up to `maxOpenMs`. The backoff is forgiven only after the breaker has stayed closed for `stabilityMs`, not on the first success, so a route that flaps every thirty seconds does not get the shortest open period every cycle.

## Nothing derives a family from a model name

A breaker keyed on `openai:gpt-4o` and a breaker keyed on `openai` are different tools, and splitting the first on a delimiter to produce the second is how a sibling that has never been called ends up refused.

This module never parses a target. Targets are opaque keys, compared exactly. Grouping exists only if you supply `endpointOf`, and even then a provider fault reaches the shared endpoint only when the provider itself said the shared front door was the problem: a DNS failure, a refused connection, a TLS failure, a connect timeout, or a gateway code such as `upstream_connect_error`. A plain 500, and a plain 503, stay on the one model. Containment is the default and escalation needs evidence, because widening on a maybe takes out routes that were answering the whole time.

Successes do feed the endpoint breaker, from every target behind it. Otherwise the endpoint would see failures and nothing else, and would trip on a ratio computed from a numerator with no denominator.

Since exact keys are the whole mechanism, two spellings of one route are refused. `openai/gpt-4o` and `openai/GPT-4o` would each open a breaker and each see part of the traffic, so neither reaches the throughput floor and a route failing every request stays closed forever. That is an `ambiguousTarget` error, not a silent second entry.

## The clock has to be monotonic

Every window and every open deadline is a difference between two clock readings. `Date.now()` moves when the system clock is corrected, and a backwards jump makes the window hold samples that have already aged out and can put an open deadline in the past, which turns a backoff into an immediate retry. The default clock is `performance.now()`, and a reading earlier than one already accepted is refused with a `badClock` error rather than absorbed.

## Known limitations

**A probe is a request that `allow()` permitted.** If you call `record()` without calling `allow()` first, outcomes arriving in half open are counted in `stats().lateSettles` and the breaker never closes. This is deliberate, since a settle with no permission cannot be distinguished from a request that was already in flight when the breaker tripped, but it does mean the two calls have to be paired.

**Half open admits one probe at a time.** On a high volume route that is a real throughput floor during recovery: closing takes at least `probeIntervalMs * (halfOpenSuccesses - 1)` after the open period ends, and everything else is refused during it. Shorten `probeIntervalMs` if that matters more than the sampling guarantee it buys.

**Re-tripping after recovery needs a full fresh window.** Clearing on close is what stops instant reopens, but it also means that if the provider is still broken, `minimumThroughput` requests have to fail again before the breaker will reopen. The half open quorum is what is supposed to catch that first, and it usually does.

**Attribution is only as good as the signal you pass.** `{ status: 400 }` with no code is a caller fault by the HTTP definition, and this module will treat it as one. If your provider returns 400 for its own internal errors, add a rule.

**A 503 stays on the model.** That is the conservative reading and it is sometimes wrong: a genuinely dead gateway returning 503 with no useful code will open every model breaker behind it one at a time rather than the endpoint breaker once. The alternative loses siblings on every single model overload, which is more common.

**A caller fault surge is reported, not acted on.** If a deploy starts sending an image format the model stopped accepting, `stats().callerFaultsByReason` will show it immediately and the breaker will do nothing, correctly. Wire that number to an alert; it is not the breaker's job.

**The evidence ring is bounded by `maxSamples`.** Past that the oldest in window sample is dropped and `stats().droppedSamples` increments, which narrows the effective window on very high volume routes.

## Test

```bash
npm install
npm test   # 133 tests: attribution, window arithmetic, probe quorum, sibling isolation
```

`test/naive-contrast.test.ts` runs the same traffic through the obvious implementation and through this one, and asserts the point where they disagree.

## License

MIT
