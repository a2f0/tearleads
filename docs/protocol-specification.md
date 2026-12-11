# Protocol Specification

This document specifies messages, proofs, encrypted payload boundaries, and
validation rules across `@tearleads/client-sdk`,
[`packages/api`](../packages/api/), and shared `@tearleads/*` packages for
identity, access, [document](./glossary/content.md#document) sync,
[blob staging](./glossary/content.md#blob-stage),
[attachment binding](./glossary/content.md#attachment-binding), and
[slots](./glossary/content.md#attachment-slot).

The executable contract is layered:

- [`packages/validators/src/request`](../packages/validators/src/request/),
  [`packages/validators/src/response`](../packages/validators/src/response/),
  and
  [`packages/validators/src/operation`](../packages/validators/src/operation/)
  define wire grammar and HTTP metadata.
- [`packages/crypto/src/keying`](../packages/crypto/src/keying/index.ts)
  defines canonical cryptographic checks.
- [`packages/api/src/workflows`](../packages/api/src/workflows/) defines
  authorized transactional transitions.
- [`packages/client-sdk/src/workflows`](../packages/client-sdk/src/workflows/)
  defines local decisions and [fail-closed](./glossary/access.md#fail-closed) response
  verification.

For document sync,
[`DocumentSyncRequestSchema`](../packages/validators/src/request/documentSyncSchema.ts)
and
[`DocumentSyncResponseSchema`](../packages/validators/src/response/documentSyncSchema.ts)
are normative wire grammar and derive TS types; request and response predicates
delegate to them.
[`documentSyncOperation`](../packages/validators/src/operation/documentSync.ts)
owns method, auth, parameters, statuses, and the canonical path. Parsing never
coerces, defaults, strips, or replaces signed input.

Auth challenge and verification use the same contract path:
[`ChallengeRequestSchema`](../packages/validators/src/request/auth/challenge.ts),
[`VerifyRequestSchema`](../packages/validators/src/request/auth/verify.ts), and
their response schemas are the runtime wire grammar, while
[`challengeOperation`](../packages/validators/src/operation/auth.ts) and
[`verifyOperation`](../packages/validators/src/operation/auth.ts) own their HTTP
metadata. API client and SDK predicates validate against these schemas.

[`openapi.json`](./openapi.json) (exported schemas as components; operations
and schemas carry plain-language descriptions) and generated TypeScript are
structural registry views. Zod is the runtime
authority; each `x-tearleads-runtime-refinements` gap needs an executable
OpenAPI-accepts/Zod-rejects witness. Crypto, transactions, convergence, and
formal guarantees lie outside these views.

Related documents:

- [glossary.md](./glossary.md)
- [api-architecture.md](./api-architecture.md)
- [access-plane.md](./access-plane.md)
- [keying-design.md](./keying-design.md)
- [security-guarantees.md](./security-guarantees.md)
- [sync and document replication](./sync/README.md) (including
  [client-sync-ordering.md](./sync/client-sync-ordering.md) and
  [loro-e2ee-sync-protocol.md](./sync/loro-e2ee-sync-protocol.md))
- [principals and policy history](./principals/README.md)
- [formal protocol models](../formal/README.md)

## Contents

- [TLP-01: Foundations, Wire Encoding & Cryptographic Objects](./protocol-specification/foundations.md)
  - [Status And Normative Conventions](./protocol-specification/foundations.md#status-and-normative-conventions)
  - [Goals](./protocol-specification/foundations.md#goals)
  - [Protocol Planes](./protocol-specification/foundations.md#protocol-planes)
  - [Wire Encoding And Canonicalization](./protocol-specification/foundations.md#wire-encoding-and-canonicalization)
  - [Domain-Separated Hashing And Framing](./protocol-specification/foundations.md#domain-separated-hashing-and-framing)
  - [Common Cryptographic Objects](./protocol-specification/foundations.md#common-cryptographic-objects)
  - [Security Considerations](./protocol-specification/foundations.md#security-considerations)
- [TLP-02: Identity, Sessions & Principal Policy](./protocol-specification/identity-and-policy.md)
  - [Identity And Session Handshake](./protocol-specification/identity-and-policy.md#identity-and-session-handshake)
  - [Two-Factor Authentication And Organization Policy](./protocol-specification/identity-and-policy.md#two-factor-authentication-and-organization-policy)
  - [Principal Policy Protocol](./protocol-specification/identity-and-policy.md#principal-policy-protocol)
  - [Security Considerations And Conformance](./protocol-specification/identity-and-policy.md#security-considerations-and-conformance)
- [TLP-03: Container Access & KEK Protocol](./protocol-specification/container-access.md)
  - [Container Access And KEK Protocol](./protocol-specification/container-access.md#container-access-and-kek-protocol)
  - [Rotation Verification And KEK Log](./protocol-specification/container-access.md#rotation-verification-and-kek-log)
  - [Writer Projections And Known Citations](./protocol-specification/container-access.md#writer-projections-and-known-citations)
  - [Principal Rematerialization And Inline Rekeys](./protocol-specification/container-access.md#principal-rematerialization-and-inline-rekeys)
  - [Acknowledgements And Conflict Codes](./protocol-specification/container-access.md#acknowledgements-and-conflict-codes)
  - [Document Link And Sync Protocol](./protocol-specification/container-access.md#document-link-and-sync-protocol)
  - [Security Considerations And Conformance](./protocol-specification/container-access.md#security-considerations-and-conformance)
- [Blobs and attachments](./protocol-specification/blobs.md)
  - [Blob Stage Protocol](./protocol-specification/blobs.md#blob-stage-protocol)
  - [Attachment Bind, Replace, Detach, And Slots](./protocol-specification/blobs.md#attachment-bind-replace-detach-and-slots)
  - [Blob Read Protocol](./protocol-specification/blobs.md#blob-read-protocol)
- [Delete and failure](./protocol-specification/delete-and-failure.md)
  - [Delete And Purge Semantics](./protocol-specification/delete-and-failure.md#delete-and-purge-semantics)
  - [Failure Semantics](./protocol-specification/delete-and-failure.md#failure-semantics)
