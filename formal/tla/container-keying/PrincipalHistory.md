# Principal history availability

[`PrincipalHistory.tla`](./PrincipalHistory.tla) checks the availability contract
for both group and organization histories. Each counter summarizes a complete,
valid signed chain. An authorized revocation remains enabled after ordinary
updates cross a fixed lifetime ceiling (`OldCeiling`). Losing all verification
progress does not prevent bounded batches from walking the accepted history
again.

| Model action or predicate | Production seam |
| --- | --- |
| `Commit` / `Revoke` | [`storeVerifiedPrincipalStateInTransaction`](../../../packages/api/src/access/shared/internal/principals/principalStateStore.ts) validates the authorized successor and rotation commitments |
| `Recover` | [`resumeStoredPrincipalHistory`](../../../packages/api/src/workflows/principals/history/principalHistoryResume.ts) resumes bounded verification; [`verifyPrincipalPolicySnapshot`](../../../packages/crypto/src/keying/principalPolicy/principalPolicy.ts) verifies the requested signed chain |
| `LoseCaches` | [`clearProcessVerificationMarkers`](../../../packages/api/src/workflows/containers/writerProjection/verificationMarkers.ts) discards volatile manifest hints; `accessManifests.verificationMac` markers may be lost, and fresh SDK storage contains no recovered keys |
| `WriteAllowed` | [`normalizeUnsignedPrincipalState`](../../../packages/crypto/src/principalState/principalState.ts), answered by the Rust core's [principal state reader](../../../packages/core/crates/tearleads-core/src/keying/principal/state.rs), enforces exact representation without an artificial lifetime history budget |

The positive configuration crosses a small modeled ceiling for both principals.
Two negative controls impose a write cutoff (`CapWrites`) or a cold traversal
cutoff (`CapReads`) at that ceiling and must violate `RevocationAvailable` or
`RecoveryCanProgress`, respectively.
`MaxHistory` bounds exploration; a reserved successor allows revocation at that
bound. It is not a production history limit. The model checks enabled progress,
not eventual completion under an infinite sequence of restarts. With both caps
disabled the enabled-action invariants hold by construction; the negative
controls establish why either cutoff violates the contract.

This is separate from `ManifestHistory`: principal state versions and container
manifest history are different counters. Cryptographic validity, authorization,
rotation, exact numeric representation, storage, and resource consumption are
outside this abstraction. The API regression
[`test/slow/principalHistoryAvailability.test.ts`](../../../packages/api/test/slow/principalHistoryAvailability.test.ts)
seeds complete signed group and organization chains through 16,384, submits the
membership revocation through the real compound endpoint, loses durable
verification markers, and recovers an older encrypted document with a fresh SDK
database.
[`principalStateCounters.test.ts`](../../../packages/crypto/src/principalState/principalStateCounters.test.ts)
and
[`principalVersionStorage.test.ts`](../../../packages/api-shared/src/principalVersionStorage.test.ts)
cover the wire/crypto and PostgreSQL representation boundaries. Principal key
epochs are a separate counter: genesis uses 1 and each rotation advances exactly
one with fresh key material. Unchanged keys retain their epoch; membership
shrink and grant removal require rotation.
[`principalPolicyEpoch.test.ts`](../../../packages/crypto/src/keying/principalPolicy/principalPolicyEpoch.test.ts)
covers full-chain and paged verification, and
[`policyEpochHttp.test.ts`](../../../packages/api/src/routes/principals/policyEpochHttp.test.ts)
checks atomic refusal and subsequent revocation over HTTP. Epochs use positive
safe integers across wire, crypto, SDK and storage. This model assumes valid
rotations rather than modeling epoch arithmetic. Cold history cost is linear;
this model makes no performance guarantee for arbitrarily large histories.

Run the full boundary scenario with
`bun run --cwd packages/api test:principal-history`. This opt-in suite serializes
the database backends because generating and cold-verifying 32,768 real signed
states is expensive. The default API suite runs the same workflow at 64 versions;
the default crypto and storage suites retain the numeric boundary regressions.

The [principal page model](./PrincipalHistoryPages.md) separately checks
publication of verified progress and retention of external-authority citations
across page boundaries.
