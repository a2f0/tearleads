# Developer Documentation

Implementation contracts, operational runbooks, and repository workflow guides.
For protocol specifications and security guarantees, see the
[documentation index](../README.md).

## Core guides

- [Architecture vocabulary](architecture-vocabulary.md): lanes, layers, planes,
  facades, and [subsystems](../subsystems.md).
- [Rust core architecture](rust-architecture.md): the 15-crate Rust workspace,
  four WASM/native host topologies, and TS-to-Rust bridge singletons.
- [Rust, WASM, and Protobuf standards](rust-standards.md): lint baseline,
  `unsafe_code` policy, WASM size budgets, and C ABI governance.
- [Core host runtime & binary ABI contract](core-host-runtime-contract.md):
  C ABI v6 & WASM boundaries, `RpcRequest`/`RpcResponse` framing, schema-driven
  `zeroize`/`require_well_formed` options, OSS billing isolation, and the 7
  `HostEffect` sync driver rules.
- [Client SDK](client-sdk.md): public API, setup, hosting, storage, seams, and
  runtime behavior for `@tearleads/client-sdk`.
- [User device state](user-device-state.md): the signed per-user device chain
  that separates the root identity from per-device keys.
- [User device pairing](user-device-pairing.md): public-key pairing rendezvous,
  cold recovery, and the two-way `Pair Device` tray app.
- [User device descriptors](user-device-descriptors.md): the sealed platform and
  operating system each device entry carries, and how pairing confirms it.
- [Verification](verification.md): local checks, test suites, and pinned tools.
- [Static analysis](static-analysis.md): push gate, harness permissions,
  documentation links, source shape, and lint policies.
- [CI and merge requirements](ci-merge-gate.md): required GitHub checks,
  sharding, and merge policy.
- [Infrastructure and deployment](infrastructure.md): environments, secrets,
  hostnames, and deployment order.

## Topic folders

- [`api/`](api/README.md): API persistence, primary-only reads, network
  failures, request cost, realtime hints, and query experiments.
- [`client-sdk/`](client-sdk.md): SDK setup, hosting, SQLite, local keyring,
  public API, seams, device-first workflows, and document guides.
- [`principals/`](principals/README.md): durable principal-history recovery,
  caching, directory bindings, key envelope candidates, and current-policy
  consumers.
- [`billing/`](billing/README.md): RevenueCat, Stripe checkout, plan changes,
  billing history, lapse and purge recovery, and payment provider operations.
- [`operations/`](operations/README.md): disaster recovery, greenfield resets,
  soft-reset drift, a telemetry overview, root operator API, Sentry diagnostics,
  error-text privacy, and click analytics.
- [`audits/`](audits/README.md): efficiency and security audit procedures,
  usage receipts, dependency audits, and test optimization.
