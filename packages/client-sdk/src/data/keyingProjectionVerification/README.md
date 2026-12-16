# Keying Projection Verification Internals

[`index.ts`](index.ts) exposes the remaining client-side principal-policy
verification helpers while container and document projection verification run in
the Rust client engine.

- At the root, [`error.ts`](error.ts) and [`types.ts`](types.ts) hold the
  shared verification error and cancellation type helpers. The retryable
  `ProjectionDependencyUnavailableError` lives in
  [`../shared/dependencyUnavailable.ts`](../shared/dependencyUnavailable.ts).
- [`principalPolicy/`](principalPolicy/) holds the principal policy cache and
  verification, projection policy and authorization evidence, and organization
  founder binding.

Keep exported verifier functions and types on [`index.ts`](index.ts) so workflow
layers do not import these internals directly.
