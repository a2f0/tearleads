# @tearleads/diagnostics

Shared privacy policy, finite app activity vocabulary, and private Sentry clients.
Web, Capacitor, Electrobun, and API hosts configure their own DSNs and code-path
allowlists; this package does not import application or server implementation
code.

The package stays one leaf library so both sides share one Sentry privacy core,
while keeping client and server surfaces isolated in separate folders under
`src/`. The
[architecture rules](../../scripts/architecture/dependencyCruiserDiagnosticsRules.ts)
match these folders by path, and each test sits beside the module it exercises:

- **`core/` (`config`, `collectionPolicy`, `fetch`, `budget`, `privacyCore`,
  `transportCore`)**: the shared privacy core. `config` and `fetch` are also
  entry points for DSN/release validation and the timeout-bounded fetch that
  client and server hosts share. Core modules import nothing from the other
  folders.
- **`client/` (`activity`, `network`, `browser`)**: supplies the app diagnostics
  contract, consent-gated browser client, and client API network-failure
  classification. Browser bundles exclude API vocabulary and discard reports.
- **`server/` (`server`)**: `server` uses an isolated scope for each explicitly
  captured server error; the API and the Electrobun main process use it. Server
  bundles exclude client activity vocabulary and network-failure code. API
  reports retain bounded, sanitized cause stacks, database acquisition
  counters, build-allowlisted route templates, and locally constructed
  aggregate discard counts; caller-supplied client reports are rejected.
- **`server/api/` (`api`, `redaction`)**: API vocabulary, error classification,
  request context, and discard reports, which Electrobun must not import. `api`
  formats untrusted API errors from the same reviewed vocabulary without Sentry
  runtime code, and `redaction` provides pure secret-form string redaction for
  operator-visible output.
- **`combined/` (`privacy`, `transport`)**: test-only compatibility entry
  points, combined dispatchers retained for cross-runtime privacy and transport
  tests; production imports are forbidden by architecture rules so bundles stay
  isolated. The bundle-isolation test lives here too.

Neither client installs automatic integrations. Each client rebuilds allowed error
fields in `beforeSend`, and the transport repeats that check before sending error
envelopes.

See [the collection and deployment policy](../../docs/developer/operations/sentry.md).
