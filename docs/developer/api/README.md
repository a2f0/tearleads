# API Implementation Guides

Implementation details for [`packages/api`](../../../packages/api/),
[`packages/api-shared`](../../../packages/api-shared/), and
[`packages/api-client`](../../../packages/api-client/). For protocol planes and
HTTP surface design, start with [API architecture](../../api-architecture.md)
and [`generated/openapi.json`](../../../generated/openapi.json).

## Guides

- [API persistence](api-persistence.md): storage backends, Drizzle migrations,
  and signed-shape invariants.
- [Primary-only database reads](primary-only-reads.md): conditional direct
  primary read-routing contract and commit-LSN tracking.
- [API network failures](api-network-failures.md): transport retries, rate
  limiting, and failure classification in `@tearleads/api-client`.
- [API request cost](api-request-cost.md): `Server-Timing` instrumentation and
  request-volume profiling.
- [Realtime hint privacy](realtime-hints.md): WebSocket subtree routing,
  interest declarations, and privacy boundaries.
- [Registration artifact batching experiment](registration-artifact-batch.md):
  SQL statement reduction measurements for registration policy bundles.

## Related references

- [Request budgets](../../sync/request-budgets.md)
- [API error diagnostics](../operations/api-sentry.md)
- [Root operator API](../operations/root-operator-api.md)
