# Protocol Specification (`draft-tearleads-protocol-00`)

This modular specification defines the normative wire encodings, cryptographic
objects, proofs, encrypted payload boundaries, state transitions, and failure
semantics across `@tearleads/client-sdk`, [`packages/api`](../packages/api/),
and shared `@tearleads/*` packages for identity, access,
[document](./glossary/content.md#document) sync,
[blob staging](./glossary/content.md#blob-stage),
[attachment binding](./glossary/content.md#attachment-binding), and
[slots](./glossary/content.md#attachment-slot).

![Tearleads modular protocol specification architecture: TLP-01 wire encoding and cryptography foundation, TLP-02 through TLP-06 protocol plane modules, and executable contract evidence across Zod/OpenAPI, the Rust core trust kernel, and TLA+/Lean 4/Kani formal proofs.](./diagrams/protocol-planes-rfc-map.svg)

## Status And Normative Conventions

- **Document status:** `draft-tearleads-protocol-00` (living greenfield draft).
  Wire shapes evolve through explicit flag-day cuts until `v1` freezes; parsers
  **MUST NOT** retain undocumented legacy fallback paths.
- **Normative keywords:** The key words "**MUST**", "**MUST NOT**",
  "**REQUIRED**", "**SHALL**", "**SHALL NOT**", "**SHOULD**", "**SHOULD NOT**",
  "**RECOMMENDED**", "**MAY**", and "**OPTIONAL**" across `TLP-01` through
  `TLP-06` are to be interpreted as described in RFC 2119 and RFC 8174 when,
  and only when, they appear in all capitals.
- **Requirement identifiers:** Normative clauses carry stable identifiers of
  the form `TLP-NN-RNN` (for example, `TLP-01-R03`) so conformance tests,
  audits, and [verification gates](../formal/verification-gates.md) can cite
  exact rules unambiguously.

## Specification Modules

| Module | Document | Plane & Scope | Primary Formal / Vector Evidence |
| --- | --- | --- | --- |
| **`TLP-01`** | [Foundations, Wire Encoding & Cryptographic Objects](./protocol-specification/tlp-01-foundations.md) | Canonical JSON, UTF-16 ordering, 41 hash domains, flat principal frame, common signed objects | [`canonical/vectors/`](../packages/core/crates/tearleads-core/src/canonical/vectors/), Kani framing proofs |
| **`TLP-02`** | [Identity, Sessions & Principal Policy](./protocol-specification/tlp-02-identity-and-policy.md) | Registration bootstrap, origin-bound challenges, device chains, 2FA, principal policy chains | `DurableIdentityBinding`, `MemberIdentityCommitment`, `MemberIdentityChain`, `OrganizationDirectoryKey` |
| **`TLP-03`** | [Container Access & KEK Protocol](./protocol-specification/tlp-03-container-access.md) | Signed container mutations, KEK rotations & `kek-log`, deduplicated projections, `knownCitations`, acks & conflicts, `idsOnly` root-membership access propagation | `NoBrickedDevice`, `InaccessibleIntermediateRepair`, `KeyringReachability`, `ManifestHistory`, `RootAccessPropagation`, `SystemSlotVersions`, Lean Gate F4 |
| **`TLP-04`** | [Document Link-Set & E2EE Sync Protocol](./protocol-specification/tlp-04-document-sync.md) | Link-set mutations, `initialSync`, atomic `blobRewraps`, DEK rotation, Loro sync, pagination, peer ownership | `ContentKeyCommitment`, `ContentWriteAuthority`, `DocumentKeyringReachability`, `PeerOwnership`, `RestartProbeConvergence` |
| **`TLP-05`** | [Blobs & Attachments Protocol](./protocol-specification/tlp-05-blobs.md) | Multipart staging, bind-time assembly, attachment slots, document-version preconditions, blob reads | `AttachmentBindAccessState`, `AttachmentBindDocumentVersion`, `AttachmentRemovedSlotDetach`, `AttachmentKeyReachability` |
| **`TLP-06`** | [Deletion, Failure Semantics & Conformance](./protocol-specification/tlp-06-delete-and-failure.md) | Signed purge proofs, leaf container delete, Trash moves, fail-closed error taxonomy, conformance matrix | `PurgeRecovery`, `NoBrickedDevice`, Lean Gate F3/F4 vectors, `test:protocol-conformance` |

## Executable Contract Layers

This specification is backed by three executable contract pillars rather than
duplicating every JSON schema by hand:

| Pillar | Location | Authority |
| --- | --- | --- |
| **Wire grammar & HTTP metadata** | [`packages/validators/src/request`](../packages/validators/src/request/), [`response`](../packages/validators/src/response/), and [`operation`](../packages/validators/src/operation/) | Normative runtime schemas deriving TypeScript types and [`openapi.json`](../generated/openapi.json); parsing never coerces, defaults, strips, or replaces signed input. Every `x-tearleads-runtime-refinements` OpenAPI gap requires an executable OpenAPI-accepts/Zod-rejects witness. |
| **Cryptographic trust kernel** | [`packages/core/crates/tearleads-core/`](../packages/core/crates/tearleads-core/) and [`packages/crypto/src/keying`](../packages/crypto/src/keying/index.ts) | Canonical serialization, domain-separated hashing, ML-KEM-1024 / ML-DSA-87 verification, and deterministic vector suites. |
| **Formal proofs & reference workflows** | [`formal/`](../formal/README.md), [`packages/api/src/workflows`](../packages/api/src/workflows/), and [`packages/client-sdk/src/workflows`](../packages/client-sdk/src/workflows/) | TLA+ models, unbounded Lean 4 proofs, Kani/Bolero harnesses, authorized atomic PostgreSQL transitions, and fail-closed client verification. |

For document sync,
[`DocumentSyncRequestSchema`](../packages/validators/src/request/documentSyncSchema.ts),
[`DocumentSyncResponseSchema`](../packages/validators/src/response/documents/documentSyncSchema.ts),
and [`documentSyncOperation`](../packages/validators/src/operation/documentSync.ts)
own the normative wire grammar and HTTP metadata. Auth challenge and
verification follow the same path via
[`ChallengeRequestSchema`](../packages/validators/src/request/auth/challenge.ts),
[`VerifyRequestSchema`](../packages/validators/src/request/auth/verify.ts), and
[`challengeOperation`](../packages/validators/src/operation/auth.ts) /
[`verifyOperation`](../packages/validators/src/operation/auth.ts).

## Related Documents

- [glossary.md](./glossary.md)
- [cipher-suites.md](./cipher-suites.md)
- [limits-hard.md](./limits-hard.md) and [limits-soft.md](./limits-soft.md)
- [keying-design.md](./keying-design.md)
- [security-guarantees.md](./security-guarantees.md)
- [api-architecture.md](./api-architecture.md),
  [access-plane.md](./access-plane.md), and [permissions.md](./permissions.md)
- [sync and document replication](./sync/README.md)
- [principals and policy history](./principals/README.md)
- [formal protocol models](../formal/README.md)

## Contents

- [TLP-01: Foundations, Wire Encoding & Cryptographic Objects](./protocol-specification/tlp-01-foundations.md)
  - [Status And Normative Conventions](./protocol-specification/tlp-01-foundations.md#status-and-normative-conventions)
  - [Goals](./protocol-specification/tlp-01-foundations.md#goals)
  - [Protocol Planes](./protocol-specification/tlp-01-foundations.md#protocol-planes)
  - [Wire Encoding And Canonicalization](./protocol-specification/tlp-01-foundations.md#wire-encoding-and-canonicalization)
  - [Domain-Separated Hashing And Framing](./protocol-specification/tlp-01-foundations.md#domain-separated-hashing-and-framing)
  - [Common Cryptographic Objects](./protocol-specification/tlp-01-foundations.md#common-cryptographic-objects)
  - [Security Considerations](./protocol-specification/tlp-01-foundations.md#security-considerations)
- [TLP-02: Identity, Sessions & Principal Policy](./protocol-specification/tlp-02-identity-and-policy.md)
  - [Identity And Session Handshake](./protocol-specification/tlp-02-identity-and-policy.md#identity-and-session-handshake)
  - [Two-Factor Authentication And Organization Policy](./protocol-specification/tlp-02-identity-and-policy.md#two-factor-authentication-and-organization-policy)
  - [Principal Policy Protocol](./protocol-specification/tlp-02-identity-and-policy.md#principal-policy-protocol)
  - [Security Considerations And Conformance](./protocol-specification/tlp-02-identity-and-policy.md#security-considerations-and-conformance)
- [TLP-03: Container Access & KEK Protocol](./protocol-specification/tlp-03-container-access.md)
  - [Container Access And KEK Protocol](./protocol-specification/tlp-03-container-access.md#container-access-and-kek-protocol)
  - [Rotation Verification And KEK Log](./protocol-specification/tlp-03-container-access.md#rotation-verification-and-kek-log)
  - [Writer Projections And Known Citations](./protocol-specification/tlp-03-container-access.md#writer-projections-and-known-citations)
  - [Principal Rematerialization And Inline Rekeys](./protocol-specification/tlp-03-container-access.md#principal-rematerialization-and-inline-rekeys)
  - [Acknowledgements And Conflict Codes](./protocol-specification/tlp-03-container-access.md#acknowledgements-and-conflict-codes)
  - [Root-Membership Access Propagation And `idsOnly` Discovery (`TLP-03-R15`)](./protocol-specification/tlp-03-container-access.md#root-membership-access-propagation-and-idsonly-discovery-tlp-03-r15)
  - [Document Link And Sync Protocol](./protocol-specification/tlp-03-container-access.md#document-link-and-sync-protocol)
  - [Security Considerations And Conformance](./protocol-specification/tlp-03-container-access.md#security-considerations-and-conformance)
- [TLP-04: Document Link-Set & E2EE Sync Protocol](./protocol-specification/tlp-04-document-sync.md)
  - [Document Link-Set Mutations](./protocol-specification/tlp-04-document-sync.md#document-link-set-mutations)
  - [Birth Seed And Lost-Response Adoption](./protocol-specification/tlp-04-document-sync.md#birth-seed-and-lost-response-adoption)
  - [Atomic Link-Set Blob Rewraps](./protocol-specification/tlp-04-document-sync.md#atomic-link-set-blob-rewraps)
  - [Document DEK Rotation And Same-Epoch Links](./protocol-specification/tlp-04-document-sync.md#document-dek-rotation-and-same-epoch-links)
  - [Encrypted Loro Sync Protocol](./protocol-specification/tlp-04-document-sync.md#encrypted-loro-sync-protocol)
  - [Mandatory Pull Pagination And Checkpoints](./protocol-specification/tlp-04-document-sync.md#mandatory-pull-pagination-and-checkpoints)
  - [Conflict, Projection, And Peer-Ownership Codes](./protocol-specification/tlp-04-document-sync.md#conflict-projection-and-peer-ownership-codes)
  - [Security Considerations And Conformance](./protocol-specification/tlp-04-document-sync.md#security-considerations-and-conformance)
- [TLP-05: Blobs & Attachments Protocol](./protocol-specification/tlp-05-blobs.md)
  - [Blob Stage Protocol](./protocol-specification/tlp-05-blobs.md#blob-stage-protocol)
  - [Attachment Bind, Replace, Detach, And Slots](./protocol-specification/tlp-05-blobs.md#attachment-bind-replace-detach-and-slots)
  - [Blob Read Protocol](./protocol-specification/tlp-05-blobs.md#blob-read-protocol)
  - [Security Considerations And Conformance](./protocol-specification/tlp-05-blobs.md#security-considerations-and-conformance)
- [TLP-06: Deletion, Failure Semantics & Conformance](./protocol-specification/tlp-06-delete-and-failure.md)
  - [Delete And Purge Semantics](./protocol-specification/tlp-06-delete-and-failure.md#delete-and-purge-semantics)
  - [Failure Semantics](./protocol-specification/tlp-06-delete-and-failure.md#failure-semantics)
  - [Conformance, Vectors, And Formal Verification](./protocol-specification/tlp-06-delete-and-failure.md#conformance-vectors-and-formal-verification)
  - [Security Considerations](./protocol-specification/tlp-06-delete-and-failure.md#security-considerations)
