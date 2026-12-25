# API network failures

Every request to the Tearleads API goes through
[`packages/api-client`](../../../packages/api-client/src/apiRequestRuntime.ts):
JSON and binary operations, signed-upload and download URLs, and the
server-events WebSocket, which the [client SDK](../client-sdk.md) opens with
[`openServerEventsSocket`](../../../packages/api-client/src/serverEventsSocket.ts).
One transport means one place that [measures requests](api-request-cost.md),
renews sessions, and explains failures.

## What a failed fetch reports

When `fetch` itself throws, no response arrived. Browsers give JavaScript only
a `TypeError` ("Failed to fetch", "NetworkError when attempting to fetch
resource.", "Load failed"), whatever the cause. The transport turns that into
an [`ApiNetworkError`](../../../packages/api-client/src/networkFailure.ts) on the
request failure's `networkError` field, with:

- method and operation path template (never the concrete path or query);
- API origin, page origin, and whether they differ;
- whether the call needs a CORS preflight (non-simple method or headers);
- attempt number (2 is the retry after a session renewal) and elapsed time;
- connectivity: the host's authoritative source when one governs it (the
  native Capacitor source, since Android WebViews
  [misreport `navigator.onLine`](../../limits-soft.md#mobile-and-desktop-shells)),
  otherwise `navigator.onLine`;
- the runtime's error name and message, and its cause's, with any URL cut to
  origin and path.

It never holds headers, tokens, bodies, or query values.

## Classifications

After a failure that is neither a cancellation nor offline, the transport runs
one follow-up probe, a `no-cors` HEAD of the API origin's root with no
credentials, headers, or body, created by
[`createApiReachabilityProbe`](../../../packages/api-client/src/apiReachabilityProbe.ts).
One probe per origin runs at a time and its result answers every failure for
15 seconds, so a burst of failed calls costs one probe; it times out after 3
seconds, and a caller abort ends the wait and the request as a cancellation.
Shells enable it with the host option `probeApiNetworkFailures`
(`TearleadsOptions.probeApiNetworkFailures`); tests leave it off.

| Classification    | Meaning                                                                |
| ----------------- | ---------------------------------------------------------------------- |
| `offline`         | The device reports no network.                                         |
| `api-unreachable` | The probe failed too: DNS, TLS, connection, or a blocked host.         |
| `cors-or-blocked` | The host answered the probe; this call hit CORS, a rule, or a drop.    |
| `timeout`         | A `TimeoutError` (the caller's signal or the runtime) ended it.        |
| `aborted`         | The caller or runtime aborted it.                                      |
| `unclassified`    | No probe ran.                                                          |

The System Monitor log line keeps the browser's message and adds the
classification and a hint, for example:

```text
POST /auth/register: Failed to fetch (api-unreachable: API host unreachable
from this browser: check DNS, extensions/shields, or network; open
https://api.tearleads.com/ in a tab)
```

Plain cancellations and unclassified failures keep the old message.

## Limits

JavaScript cannot read the browser's network error code. A stale DNS cache
entry (`net::ERR_NAME_NOT_RESOLVED`), an extension or shield
(`net::ERR_BLOCKED_BY_CLIENT`), a TLS failure, and a refused connection all
read as `api-unreachable`; only the browser's console or network panel names
the cause. A `cors-or-blocked` failure can also be a connection that dropped
after the probe succeeded. `navigator.onLine` can be true without a working
network, which then reads as `api-unreachable`. No same-origin probe runs, and
an API on the page's own origin is not probed: the web app's service worker can
answer same-origin requests from cache, so neither would prove the host or this
device is reachable. Those failures stay `unclassified`.

## Reporting to Sentry

The SDK hands every failure except a plain cancellation (`aborted`) to
`Tearleads.subscribeApiNetworkFailures`, whether or not its caller reports
errors; the app forwards it to the host diagnostics, so the web app, mobile
WebViews, and the desktop renderer report it when their [private error
diagnostics](../operations/sentry.md) are configured. Without a DSN, and in the
demo and development, nothing subscribes and nothing is sent.
[`packages/diagnostics/src/client/apiNetworkFailure.ts`](../../../packages/diagnostics/src/client/apiNetworkFailure.ts)
reduces each failure to coarse tags, and the event boundary rejects a network
event any of whose tags leaves this vocabulary.

| Field | Decision | Sent as |
| --- | --- | --- |
| classification | send | the class (`aborted` is never reported) |
| method | send | `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, else `other` |
| path template | send | an exact registered operation template, else `other` |
| attempt | send | `1`, `2`, else `other` |
| elapsed time | coarsen | `lt-100ms`, `lt-1s`, `lt-3s`, `lt-10s`, `lt-30s`, `gte-30s` |
| connectivity | send | `online`, `offline`, `unknown` |
| cross-origin, preflight | send | `true`, `false` (cross-origin also `unknown`) |
| API origin | coarsen | `default` for https `tearleads.com` hosts, `unknown` when absent, else `custom` |
| page origin | coarsen | `default` for the app's own origin, `unknown` when absent, else `custom` |
| probe result | send | `reachable`, `unreachable`, `not-run` |
| error and cause names | coarsen | a fixed list of runtime error names, `none` for an absent cause, else `other` |
| error message | coarsen | a label for a known browser phrasing, else `other` |
| hint, cause message | drop | never sent: they can name an origin or a URL path |

Headers, tokens, bodies, query values, ids, user ids, concrete URLs, and
self-hosted or custom origins never leave the device. The app registers the
operation registry's path templates
([`apiRouteTemplates`](../../../packages/app/src/host/AppDiagnostics.ts)) with
the diagnostics client before subscribing; both the reporter and the event
boundary admit only those exact strings, so a concrete path, even one shaped
like a template, reads `other`, and before registration every route does. A test
checks every registered template is sent as itself. Events carry no stack, since
no application code failed, and the fixed message
`API request failed without a response (<class>)`.

The first failure of each class in a page load becomes a `warning` event;
later ones become `api.network` breadcrumbs holding the class, method, path
template, attempt, elapsed bucket, and connectivity. A breadcrumb repeating the
same class, method, and template within a minute is dropped, and at most ten
network breadcrumbs follow each activity breadcrumb (or trail clear), so a
dead network sends at most five events per page load and cannot flush the
30-crumb activity trail. The [client event budget](../operations/sentry.md#collection-policy)
(five a minute, twenty a page load) still applies.

## Network use outside the API client

`bun run lint:architecture` fails when client-side packages (app, client SDK,
the shells, diagnostics, sqlite-worker, ui, website, windowing) use `fetch`,
`XMLHttpRequest`, `WebSocket`, `EventSource`, or `sendBeacon` directly. The
check,
[`scripts/architecture/apiTransport.ts`](../../../scripts/architecture/apiTransport.ts),
lists each file that legitimately uses the network for something other than
the API, with its reason:

- same-origin static Continuity seed assets loaded on demand by the demo and
  developer seeding tools
  ([`continuityAssetFetcher.ts`](../../../packages/app/src/providers/seed/continuityAssetFetcher.ts));
- the web page downloading its same-origin WebAssembly file
  ([`fetchPageCore.ts`](../../../packages/app-web/src/page-core/fetchPageCore.ts));
- Sentry envelopes and the packaged `sentry-assets.json`
  ([`packages/diagnostics`](../../../packages/diagnostics/));
- the Capacitor scanner reading a captured photo from a local file URL;
- the Electrobun download, telemetry-consent, and authenticated native
  SQLite/blob bridges to its local Bun host
  ([`nativeBridgeClient.ts`](../../../packages/app-electrobun/src/renderer/nativeBridgeClient.ts)),
  and that host's own request handlers;
- the app-web and website Worker scripts, which answer requests that match no
  static asset;
- the co-located Rust engine Dedicated Worker sync effect runner
  ([`coLocatedRustSyncRunner.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustSyncRunner.ts)),
  which executes HTTP and WebSocket host effects emitted by
  `tearleads-engine-wasm`, and its worker entrypoint
  ([`engineWorkerEntrypoint.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/engineWorkerEntrypoint.ts)),
  which fetches the same-origin `tearleads_engine_wasm.wasm` asset;
- sqlite-worker's `file:` wasm loads under Bun;
- the website's installer metadata from the downloads bucket.

Third-party SDKs (Stripe.js, Sentry's browser transport) and the website's
screenshot gallery from `@a2f0/agent-tool` make their own requests inside their
packages. Signed blob URLs point at object storage, but
the API client still makes those requests.
