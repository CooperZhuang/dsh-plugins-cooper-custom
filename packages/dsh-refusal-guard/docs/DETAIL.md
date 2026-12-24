# Refusal guard

DeepSeek can end a stream with `stop_reason: "refusal"`. DSH reports that as `CONTENT_REFUSED`, the model's partial reply is dropped, and the turn fails with `DeepSeek refused to answer under its content safety review`. A refusal is not deterministic: the same conversation can pass on the next sample, so one borderline sample costs the whole turn and the user has to type `继续`.

This plugin handles that one failure on `agent/request-finish`, the waterfall event the agent loop dispatches after every model-request attempt. It checks the finish reason first (only `error` and `aborted` continue), then does two things in order.

1. **Retry the same step.** Up to `maxRetries` times with exponential backoff. The retry re-runs the same request, which is prefix-cached and invisible: if the next sample passes, nothing else happens.
2. **Queue one continuation.** When every retry is refused, the plugin queues a user-role message through `Agent.followup()` and leaves the failure terminal. The turn still ends with its error, and the queued message then opens the next turn by itself, telling the model that a content review blocked the reply and to continue with a different phrasing.

## What it does not do

- It never edits the request. A loop-built request is a pure function of the session log, so the plugin reads the failure and nothing else.
- It does not bypass content review. A genuinely blocked topic still ends up failing after the budget is spent; the plugin only removes the cost of a bad sample.
- It reacts to one failure code. Transport, quota, auth, and context errors keep their own handling.

## Configuration

Row `refusal-guard` in the profile's `cordis.patch.yml`. A row-level `config` replaces the bundle default as a whole, so repeat every value you keep.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` mounts the listener inert and logs it. |
| `code` | `CONTENT_REFUSED` | Failure code to react to. |
| `maxRetries` | `2` | Same-step retries before a continuation. `0` skips straight to the continuation. |
| `initialDelayMs` | `800` | First backoff, doubled per retry. |
| `maxDelayMs` | `6000` | Upper bound for one wait. |
| `maxAutoContinuations` | `2` | Continuations one session may receive; the cap keeps a blocked topic from spinning. |
| `continuePrompt` | see `index.js` | Model-facing text of the queued continuation. |

## Log lines

Every decision writes one line under the `[refusal-guard]` prefix, so the plugin's own history is readable in the host log:

- `mounted pid=… failureCode=… retries=… continuations=…`
- `<session>:<turn>:<step> CONTENT_REFUSED refused; retry 1/2 in 800ms`
- `<session>:<turn>:<step> CONTENT_REFUSED refused after 2 retries; queued auto-continuation 1/2 — it opens the next turn`

## Limits

- The retried request bills its input tokens again (mostly prefix-cache reads); a refusal already bills the refused output.
- The continuation is a real user-role message in the session log. Its source is `cordis-host-runner`, not `user`, so it is distinguishable from something the user typed; the transcript still shows an extra turn that ended in an error.
- A profile that already adds `CONTENT_REFUSED` to a provider's `retryableCodes` retries as well; with `maxRetries` above `0` the two budgets add up. Pick one owner: keep the provider policy as it is, or raise its codes and set `maxRetries: 0` here.
