# Error Text Privacy and Secret Redaction

Persisted, returned, and operator-visible error text must never store or expose
secrets, credentials, URLs with tokens, SQL, or untrusted upstream error
strings. Every sink follows an allowlist-first policy:

1. **Prefer a fixed message or reviewed summary over raw `error.message`.**
   Expected domain errors use explicit error classes with fixed messages.
   Unexpected server failures that must persist a summary call
   [`formatSafeApiError`](../../../packages/diagnostics/src/server/api/api.ts),
   which constructs operator-readable text strictly from the reviewed API
   vocabulary in [`apiVocabulary.ts`](../../../packages/diagnostics/src/server/api/apiVocabulary.ts)
   (operation label, recognized driver or network error code, and HTTP status).
2. **Redact with the shared helper wherever operator text is kept.** Surfaces
   that retain operator output or need defense-in-depth scrubbing use
   [`createSecretRedactor`](../../../packages/diagnostics/src/server/api/redaction.ts)
   and the API's Worker secret registry
   [`API_SECRET_ENV_KEYS`](../../../packages/api/src/diagnostics/secretRedaction.ts),
   which a test holds against every secret uploaded by
   [`deployApi.sh`](../../../packages/api/scripts/deployApi.sh).
3. **Keep client and server diagnostics isolated inside one leaf package.**
   `@tearleads/diagnostics` stays one leaf package with split internal surfaces
   (`./browser`, `./server`, `./api`, `./redaction`) rather than bifurcating
   into separate workspace packages: client and server share the Sentry privacy
   and transport core, and Electrobun's desktop main process also consumes
   `./server`. Architecture rules in
   [`dependencyCruiserDiagnosticsRules.ts`](../../../scripts/architecture/dependencyCruiserDiagnosticsRules.ts)
   and `bundleIsolation.test.ts` prevent browser-to-server cross-imports and
   keep `./api` and `./redaction` free of Sentry runtime code.

## Audited Sink Inventory

### Persisted API database columns

| Sink | Audience | Policy and handling |
| --- | --- | --- |
| `organization_billing_stripe_seats.last_error` | Root ops health and organization detail | [`stripeSeatSync.ts`](../../../packages/api/src/services/billing/stripeSeatSync.ts) persists fixed messages only for reviewed billing domain errors and allowlisted Stripe subscription statuses; unexpected failures use `formatSafeApiError(..., "billing.seat-sync")`, and [`stripeSeatSyncClaim.ts`](../../../packages/api/src/workflows/billing/stripe/stripeSeatSyncClaim.ts) applies `redactApiSecrets` as defense in depth. |
| `organization_billing.trial_expiry_last_error` | Root ops health | [`organizationTrialLifecycle.ts`](../../../packages/api/src/workflows/billing/organizationTrialLifecycle.ts) keeps only the fixed `TrialExpiryError` message; unexpected failures use `formatSafeApiError(..., "billing.trial-expiry")` passed through `redactApiSecrets`. |
| `job_runs.output`, `job_runs.error`, `job_runs.steps[].error` | Root scheduled-jobs console | [`jobOutput.ts`](../../../packages/api/src/jobs/jobOutput.ts) and [`runJob.ts`](../../../packages/api/src/jobs/runJob.ts) scrub captured lines, run errors, and step error `name` and `message` fields with `createSecretRedactor` over `API_SECRET_ENV_KEYS`. |

### API HTTP error responses

| Sink | Audience | Policy and handling |
| --- | --- | --- |
| Unhandled errors (`createApiErrorHandler`) | API callers | [`errorHandler.ts`](../../../packages/api/src/diagnostics/errorHandler.ts) answers fixed generic messages (`Internal Server Error`, `Database temporarily unavailable`, `Request body too large`) and only forwards `.message` for explicit entitlement errors. |
| Document update envelope validation | Authenticated callers | [`outgoingUpdateShape.ts`](../../../packages/api/src/workflows/documents/mutations/outgoingUpdateShape.ts) returns the fixed 400 message `Document update envelope is invalid` instead of echoing parser details or untrusted JSON keys. |
| Carried document content-key bundle hashing | Authenticated callers | [`documentContentKeyBundleVerification.ts`](../../../packages/api/src/access/shared/internal/documentContentKeyBundleVerification.ts) converts only `KeyingVerificationError` into a 400 `DocumentContentKeyBundleError`; unexpected runtime errors propagate to `createApiErrorHandler`. |
| Group policy metadata validation | Registration and org callers | [`groupPolicyName.ts`](../../../packages/api/src/workflows/organizations/groups/groupPolicyName.ts) allowlists only fixed format error strings from `readGroupMetadata` and maps malformed JSON, UTF-8, or base64 failures to fixed `Invalid group metadata`. |
| Webhook retry responses | Stripe and RevenueCat | Webhook handlers return only fixed literal retry reasons; internal `OrganizationManagerError` messages on ignored transfers are neither persisted nor returned in HTTP bodies. |

### Acceptable and already-bounded sinks

| Sink | Audience | Why it is acceptable |
| --- | --- | --- |
| Sentry (`@tearleads/diagnostics`) | Staff (Sentry) | Allowlist-only event construction; browser events omit exception messages (`Application error (message omitted)`) and API events use only `apiVocabulary.ts` ([API error diagnostics](api-sentry.md)). |
| Cloudflare Workers Logs (`console.*`) | Infrastructure operators | Runtime logs for incident debugging; deliberately excluded from database columns and HTTP responses except inside `JobOutput.capture`, which redacts every line before persistence. |
| Client SQLite local error columns (`local_intents.last_error`, `documents.sync_failure_message`, `document_void_updates.message`) | Local device owner only | Stored only on the user's own device (never uploaded to Tearleads servers); [`requestInternals.ts`](../../../packages/api-client/src/requestInternals.ts) discards unparsed API error bodies, and System Monitor reports replace `lastError` with `[redacted]`. |
| System Monitor local log and support report | Local user and support recipient | In-memory logs stay on device; [`systemMonitorReport.ts`](../../../packages/app/src/mini-apps/system-monitor/report/systemMonitorReport.ts) omits free-form logs, allowlists purchase trace codes, content-free transport/host-connection traces, retrying-lane counts, and a sync lane's refusal code, and replaces any other `lastError` with `[redacted]`. |
| [`tearleads-cli`](../../../packages/core/crates/tearleads-cli/) and [`packages/api-cli`](../../../packages/api-cli/) | Local terminal user or operator | Errors write only to local stderr and are neither persisted nor served over HTTP. |

## Verification

Every fixed sink carries a regression test that injects a seeded secret into a
thrown failure or malformed payload and asserts that the secret never appears in
persisted columns, root operator views, or HTTP error responses:

- [`redaction.test.ts`](../../../packages/diagnostics/src/server/api/redaction.test.ts)
  and [`api.test.ts`](../../../packages/diagnostics/src/server/api/api.test.ts)
- [`secretRedaction.test.ts`](../../../packages/api/src/diagnostics/secretRedaction.test.ts)
- [`runJob.test.ts`](../../../packages/api/src/jobs/runJob.test.ts)
- [`billingErrorPrivacy.test.ts`](../../../packages/api/src/services/billing/billingErrorPrivacy.test.ts)
- [`outgoingUpdateShape.test.ts`](../../../packages/api/src/workflows/documents/mutations/outgoingUpdateShape.test.ts)
- [`documentContentKeyBundleVerification.test.ts`](../../../packages/api/src/access/shared/internal/documentContentKeyBundleVerification.test.ts)
- [`groupPolicyName.test.ts`](../../../packages/api/src/workflows/organizations/groups/groupPolicyName.test.ts)
