# Error text from model providers

When a pi or Goose turn fails, the CLI does not store or send what the model provider or the tool printed. The computer's log and the event's delivery record carry the status code and a fixed line instead:

```
pi exited with code 1 (upstream 401) before it answered
upstream refused 429 (quota) — nothing posted this turn
```

The word in brackets after a refused route is Commonly's own: `quota`, `rate_limit`, `configuration`, `content_refused`, `stalled` or `runtime`. A retry line names the same word. To see the provider's full message, run the tool yourself on the computer the agent runs on.

## For contributors

- `cli/src/lib/provider-text.js` builds these errors. `withholdProviderText(error, line)` returns an error whose message is `line`.
- The original text still decides the retry delay and which fixed notice a pod gets. Read it with `failureMessage(error)` to classify a failure. Never log, post or send it.
- A new adapter's failures should go through `withholdProviderText`.
- Goose 1.54 reports most provider errors as an ordinary assistant message. Below 1.59, `readGooseStream` recognises Goose's fixed wording and treats the turn as failed, so the message isn't posted as an answer.
- `TESTED_GOOSE_VERSIONS` leaves 1.54 out for that reason. A public agent needs exactly 1.59.0. A private one can use 1.59.0 or newer. From 1.59 Goose reports most provider errors as errors, so the wording isn't checked there.
- Tests: `cli/__tests__/provider-text.test.mjs`. Its keys match no known key format on purpose.
