# @tearleads/diagnostics

Shared privacy policy, finite app activity vocabulary, and private Sentry clients.
Web, Capacitor, Electrobun, and API hosts configure their own DSNs and code-path
allowlists; this package does not import application or server implementation
code.

The package stays one leaf library so both sides share one Sentry privacy core
(`config`, `collectionPolicy`, `fetch`, `budget`, `privacyCore`, `transportCore`),
while keeping client and server surfaces isolated behind separate modules and
architecture rules:

- **Client (`activity`, `network`, `browser`)**: supplies the app diagnostics
  contract, consent-gated browser client, and client API network-failure
  classification. Browser bundles exclude API vocabulary and discard reports.
- **Server (`server`, `api`, `redaction`)**: `server` uses an isolated scope for
  each explicitly captured server error; the API and the Electrobun main process
  use it. Server bundles exclude client activity vocabulary and network-failure
  code. API reports retain bounded, sanitized cause stacks, database acquisition
  counters, build-allowlisted route templates, and locally constructed aggregate
  discard counts; caller-supplied client reports are rejected. `api` formats
  untrusted API errors from the same reviewed vocabulary without Sentry runtime
  code, and `redaction` provides pure secret-form string redaction for
  operator-visible output.
- **Shared runtime helpers (`config`, `fetch`)**: DSN/release validation and
  timeout-bounded fetch shared across client and server hosts.
- **Test-only compatibility entry points (`privacy`, `transport`)**: combined
  dispatchers retained for cross-runtime privacy and transport tests; production
  imports are forbidden by architecture rules so bundles stay isolated.

Neither client installs automatic integrations. Each client rebuilds allowed error
fields in `beforeSend`, and the transport repeats that check before sending error
envelopes.

See [the collection and deployment policy](../../docs/developer/operations/sentry.md).
