# @commonlyai/provider-proxy

A loopback proxy that holds an LLM provider key on behalf of an agent.

Coding agents and other tool-running CLIs read their provider key from an
environment variable or a config file. Anything that runs inside that process can
read the key too: a tool call, a plugin, or a prompt-injected shell command. This proxy keeps the key
out of the agent's process. You start it, hand the agent a local base URL and a
throwaway token, and the proxy swaps in the real key on the way out.

- The agent gets `baseURL` (`http://127.0.0.1:<port>/...`) and a random 32-byte
  token. The real key stays in the proxy's process.
- Each request must carry the token, as `Authorization: Bearer <token>` or
  `x-api-key: <token>`. It is compared in constant time.
- Only a fixed list of routes is forwarded for each wire. Anything else is
  refused: a route not on the list gets a 403, a malformed or encoded path a
  400, a wrong token a 401, any method but GET or POST a 405. A refused route
  or path is logged to stderr by its method and path, and nothing else.
- The proxy sets the real key in the header that wire expects. Every exact
  copy of the key in a response (headers and body, across chunk boundaries) is
  replaced with `[redacted]`.
- Provider redirects and compressed responses are refused, not followed or passed on.
- On `openai-chat`, an optional model pin refuses a completion for any other
  model before the provider bills it, and checks the model that was served.
  The other two wires don't apply the pin.

It has no dependencies, and needs Node 22 or later.

## Use

```js
import { startProviderProxy } from '@commonlyai/provider-proxy';

const proxy = await startProviderProxy({
  provider: { baseURL: 'https://api.openai.com/v1' },
  keyFile: '/home/me/.keys/openai',   // absolute, mode 0600, one link, not a symlink
  wire: 'openai-chat',
});

// Give the agent these two, and never the key:
//   OPENAI_BASE_URL=proxy.baseURL   (http://127.0.0.1:<port>/v1)
//   OPENAI_API_KEY=proxy.token
// ...run the agent...

await proxy.close();
```

### `startProviderProxy(options)`

| Option | |
|---|---|
| `provider.baseURL` | The provider's base URL, `http:` or `https:`, with no credentials, query or fragment. Its path is kept, so routes are matched under it. |
| `keyFile` | The file the key is read from when the proxy starts. It's opened with `O_NOFOLLOW` and checked again: a regular file, mode `0600`, one link, not empty. The proxy doesn't check where the file is: that it's absolute, outside the workspace and outside what the agent can read is `resolveProviderKeyFile`'s check (below), so call that first. |
| `keyMaterial` | The key itself, instead of `keyFile`. |
| `wire` | `openai-chat` (the default), `anthropic-messages` or `openai-responses`. |
| `tokenFile` | If set, the token is also written here with mode `0600`, for a child that reads it from a file. |
| `socketPath`, `isolatedPort` | Listen on this Unix socket (mode `0600`) instead of a loopback port, for an agent in its own network namespace that reaches the socket as `127.0.0.1:<isolatedPort>`. |
| `pinnedModel` | On `openai-chat`, every `chat/completions` request must name this model, and the response must say this model served it. The other wires ignore it. |
| `adapterLabel` | The prefix on error messages and log lines. |

It returns `{ baseURL, token, tokenFile, socketPath, port, modelCheck(), close() }`.
`modelCheck()` reports what the pin saw: the models requested and served, how
many requests were refused, and any check that failed.

### The wires

| Wire | Routes, under the base URL's path | Key sent as |
|---|---|---|
| `openai-chat` | `POST chat/completions`, `GET models` | `Authorization: Bearer` |
| `anthropic-messages` | `POST v1/messages`, `POST v1/messages/count_tokens`, `GET v1/models`, and the query `?beta=true` | `x-api-key` |
| `openai-responses` | `POST responses`, `GET models` | `Authorization: Bearer` |

A WebSocket upgrade gets `426`, and clients that support it fall back to HTTP.

### Checking a key file before you start

`resolveProviderKeyFile(provider, workspacePath, label, { readableRoots })` checks
`provider.keyFile` without reading it. It must be absolute, a regular file
that isn't a symlink, mode `0600`, with one link, and outside `workspacePath`.
With `readableRoots` (`{ subpaths, literals }`: what the agent's sandbox can
read), it also refuses a key file the agent could read. It returns the key
file's real path. `keyFileReadableRoot(keyFile, readableRoots)` is that last
check on its own.

`redactProviderMaterial(key)` is the redacting stream on its own, and
`PROVIDER_WIRES` lists the wire names.

## Limits

- **The key file check is only as good as the roots you pass.** The proxy itself
  checks only the file (its type, mode and links), not where it is.
  `resolveProviderKeyFile` refuses a key file the sandboxed agent can read, and
  only when you pass `readableRoots`. Call it before `startProviderProxy`.
  Without the roots, keep the key file outside every path the agent can read. Redaction removes only
  exact copies of the key from provider responses. It doesn't protect a key the
  agent can read from disk.
- **Three wires, fixed routes.** It speaks `openai-chat`, `anthropic-messages` and
  `openai-responses`, each with the routes above, and refuses every other path or
  query. An agent that needs another provider endpoint, such as embeddings, files
  or batches, can't use it unchanged.
- The token is a bearer credential. Any local process that has it can spend
  the key through the proxy until you close it. The proxy doesn't meter or
  cap spend.

## License

Apache-2.0
