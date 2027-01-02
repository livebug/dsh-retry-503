# dsh-retry-503

Wait and retry model requests in an agent turn when the model API returns HTTP 503 or 429, so a temporary provider outage or rate limit does not end the turn.

English | [中文](README.zh.md)

## What it does

- Retries HTTP 503 and 429 failures of model requests in an agent turn.
- Also catches 503/429 responses whose body makes the built-in policy classify the failure as non-retryable, such as a 503 with an `INVALID_REQUEST` body, or a 429 that is not classified as `RATE_LIMIT`.
- Default policy: up to 10 retries per step, with 2 s to 60 s exponential backoff and 20% jitter (about 6 minutes total).
- Counts retries already made by the built-in `dsh-llm-retry` policy and reuses its retry id, so the Chat UI shows one combined retry chain.
- Honors a provider `Retry-After` delay, capped at `maxDelayMs`.
- Cancels an active wait when the turn is cancelled or the plugin is disabled or removed.
- Leaves other errors to the built-in policy. Direct `ctx.llm.stream()` calls, such as session-title generation, are not retried.
- Each retry is another billed provider request.

## Why it is needed

Some OpenAI-compatible providers return HTTP 503 with a body such as:

```json
{
  "message": "The service is temporarily unavailable. Please try again later.",
  "type": "invalid_request_error",
  "code": "21201"
}
```

The built-in retry policy classifies that failure as `INVALID_REQUEST` and does not retry it. This plugin matches the HTTP status instead, so the turn waits and tries again.

HTTP 429 is normally classified as `RATE_LIMIT` and retried by the built-in policy. This plugin also matches the HTTP status, so it covers misclassified 429 responses and continues the same retry chain after the built-in budget is exhausted.

## Requirements

- DSH `0.2.x`, `0.3.x`, or `0.4.x` (tested on `0.2.2-rc.5`, `0.3.0-rc.5`, and `0.4.1-alpha.2`).
- The standard base profile already provides the agent loop and `dsh-llm-retry`.

## Compatibility

- DSH 0.2 and 0.3 dispatch failures on `agent/request-error`; DSH 0.4 dispatches them on `agent/request-finish`. The plugin registers both and normalizes their payloads.
- DSH 0.2 sessions expose `snapshotEvents` rather than `readEvents`; the plugin falls back to it when `readEvents` is absent.
- The `engines.dsh` range is `>=0.2.0-0 <0.5.0-0`.

## Install

From the **Plugins** page: **Installed → Add plugin**, then paste:

```text
https://github.com/livebug/dsh-retry-503
```

Or use `plugin_manager`:

```text
install_bundle  target: git+https://github.com/livebug/dsh-retry-503.git
```

Local development: point `install_bundle` at this directory, which links the checkout so edits reload through HMR.

## Configuration

The bundle inserts the `retry-503` row with these defaults:

```yaml
- id: retry-503
  config:
    statuses: [503, 429]
    maxRetries: 10
    initialDelayMs: 2000
    maxDelayMs: 60000
    jitterRatio: 0.2
```

There is no settings page. Override the row in the profile's `cordis.patch.yml` to change the policy:

```yaml
- id: retry-503
  config:
    statuses: [503, 429]
    maxRetries: 20
    initialDelayMs: 3000
    maxDelayMs: 120000
    jitterRatio: 0.2
```

Disable the row in Plugin Manager to turn retries off and restore the previous behavior.

The row id stays `retry-503` for compatibility with existing profile overrides, even though the plugin now handles 429 as well.

## Behaviour

| Situation | Result |
|---|---|
| HTTP 503 with `INVALID_REQUEST` (for example SCNet) | Retried by this plugin |
| HTTP 503 classified `SERVER` | Built-in policy retries first, then this plugin continues the same chain until the budget is exhausted |
| HTTP 429 (usually `RATE_LIMIT`) | Built-in policy retries first when eligible; this plugin also matches the HTTP status and continues the same chain |
| Other errors | Handled by the existing policy, unchanged |
| Retry budget exhausted | Failure delegated to other recovery listeners, then the turn ends |
| Turn cancelled or plugin disabled | Active wait aborted |
| Direct `ctx.llm.stream()` call (for example session-title generation) | Not retried |

The plugin reads `llm/retry` events for the same provider, turn, and step. If the built-in policy already made more than `maxRetries` retries, this plugin adds none.

## Development

The plugin is plain JavaScript with no build step and no runtime dependencies.

```sh
node --test test/retry-503.test.mjs
```

## License

MIT
