# @tearleads/crypto

The cryptography and keying protocol shared by the client SDK and the API:
primitives, key and content envelopes, signed principal state, and the
verifiers for every signed keying artifact. Both sides of the trust boundary
import the same code, so a client and the API agree on each canonical byte
string, hash domain, and signature check. It depends only on
`@tearleads/core` (the Rust core that computes its post-quantum primitives,
SHA-256, HMAC-SHA-256, HKDF-SHA-256, identity seed phrases, canonical JSON,
and keying hashes), `@tearleads/encoding`, and `@tearleads/validators`.

Public-key operations are post-quantum only: ML-KEM-1024 encapsulates keys and
ML-DSA-87 signs, with AES-256-GCM for payloads and key wrapping. The
[cipher suites](../../docs/cipher-suites.md) reference maps each primitive to
where it is used, and the [keying design](../../docs/keying-design.md) explains
how the pieces fit.

## Layout

| Path | Contents |
| --- | --- |
| [`src/primitives`](src/primitives/) | AES-256-GCM payloads, SHA-256, HMAC-SHA-256, and HKDF-SHA-256 on the Rust core, fingerprints and incremental hashing, hex encoding, and canonical string ordering |
| [`src/encapsulation`](src/encapsulation/) | ML-KEM key pairs, recipient encryption, and DEK wrapping |
| [`src/signing`](src/signing/) | ML-DSA key pairs, signing, verification, and signature histories |
| [`src/envelopes`](src/envelopes/) | Content-key envelopes, encrypted blob envelopes and content metadata, and encrypted document updates |
| [`src/identity`](src/identity/) | Sign-in challenges, the BIP39 identity seed phrase, per-device key generation, identity links, canonical identity trust domains, and identity bundle fingerprints |
| [`src/principalState`](src/principalState/) | Signed group and organization principal state, container grants, and member envelopes |
| [`src/organization`](src/organization/) | Encrypted group metadata, organization system container slots, and signed organization leave and replacement requests |
| [`src/keying`](src/keying/) | The keying protocol's signed artifacts and their verifiers; [`index.ts`](src/keying/index.ts) lists its public functions |

The keying folders:

| Path | Contents |
| --- | --- |
| [`src/keying/core`](src/keying/core/) | Canonical encoding and hash domains, shared field readers, and verification errors |
| [`src/keying/access`](src/keying/access/) | Access events, access manifests and their snapshots, local checkpoints, and held writer projection citations |
| [`src/keying/containerAccess`](src/keying/containerAccess/) | Container access manifests: grants, moves, rekeys, recitations, parent edges, and path access levels |
| [`src/keying/containerKek`](src/keying/containerKek/README.md) | Container KEK state, wrapping, keyrings, and content-key target derivations |
| [`src/keying/documentAccess`](src/keying/documentAccess/) | Document link sets, citation scopes, write authority, purges, attachment bindings, and `@tearleads/crypto/documentPeerSpans` per-device peer-ownership judgement (`tearleads-core`) |
| [`src/keying/principalPolicy`](src/keying/principalPolicy/) | Principal policy bundles, chain entries, transitions, signatures, and authorization selection |
| [`src/keying/principalPolicyCurrent`](src/keying/principalPolicyCurrent/) | The current principal policy and its mutation, successor, and predecessor-reference checks |
| [`src/keying/principalPolicyHistory`](src/keying/principalPolicyHistory/) | The principal policy history verifier, its index, pages, progress, and reference proofs |
| [`src/keying/transparency`](src/keying/transparency/) | Canonical-JSON and RFC 6962 Merkle trees/proofs, plus `@tearleads/crypto/transparency` helpers for `root_identity_pop` and C2SP checkpoints/cosignatures |
| [`src/keying/userDeviceState`](../../docs/developer/user-device-state.md) | A user's signed device chain: per-device keys under a root identity, key epoch envelopes, and the sealed user keyring |
| [`src/keying/writeHeader`](src/keying/writeHeader/) | Signed document and blob write headers and their authorization |
| [`src/keying/properties`](src/keying/properties/) | Property-based tests over generated keying histories |

A new module goes in the folder for its artifact, not in `src` or
`src/keying` directly.

The root entry point exports the public functions. Keep canonical hashing
domains and exported names stable: signed artifacts already in storage depend
on them. Sort hash-adjacent strings with
[`compareCanonicalStrings`](src/primitives/canonicalOrdering.ts), never a
locale-dependent comparison (`bun run lint:canonical-ordering` enforces this).

## Canonical JSON

Every keying hash and signature covers canonical JSON: object keys in UTF-16
code unit order, strings and numbers spelled as `JSON.stringify` spells them,
and no whitespace. A hash or signature is made over the frame
`{"domain": <domain>, "payload": <value>}`, so one made for one purpose never
verifies for another.

`@tearleads/core` produces these bytes. Its
[`canonical`](../core/crates/tearleads-core/src/canonical.rs) module reads a
JSON text and writes its canonical form, lists the hash domains, and holds the
string order; [`canonical.ts`](src/keying/core/canonical.ts) is the adapter:

- [`serializeKeyingCanonicalJson`](src/keying/core/canonical.ts),
  [`encodeDomainPayload`](src/keying/core/canonical.ts), and
  [`computeKeyingDomainHash`](src/keying/core/canonical.ts) each cross into the
  core once. `computeKeyingDomainHash` returns a promise, as its callers
  expect, but the digest is computed before it returns.
- The adapter first refuses what a JSON text cannot say and only a JavaScript
  value can be: an undefined property, an array hole, an object that is not
  plain, a value nested more than 128 levels (which a value that contains
  itself is), negative zero, a number that is not finite, and a lone
  surrogate. It hands the core the text of a copy it made while checking, so
  each property is read once.
- The core keeps the memory a request grew it to, so it is handed at most
  64 KiB of JSON text at a time. A longer value is written as its parts
  ([`canonicalPieces.ts`](src/keying/core/canonicalPieces.ts)): the core
  still writes every number and every string, array, or object whose text
  fits, and the adapter writes what is left around them, which is an array's
  brackets and commas, an object's braces and its keys in
  `compareCanonicalStrings` order, and a string too long by itself, spelled
  by `JSON.stringify`. A hash of such a value is fed to the core's SHA-256 in
  slices. A megabyte ciphertext, a sealed keyring, or a write header with
  thousands of citations therefore never crosses in one piece.
- The core refuses the rest: a repeated key, input after the value, nesting
  past the same 128 levels, an escaped lone surrogate, and a number that reads
  as negative zero or as no finite double.
- [`KeyingHashDomain`](src/keying/core/keyingHashDomains.ts) mirrors the
  core's list of domains, and a
  [test](src/keying/core/keyingHashDomains.test.ts) holds the two equal. Add a
  domain to
  [`domain.rs`](../core/crates/tearleads-core/src/canonical/domain.rs) first.

A refusal from the core arrives as a `KeyingVerificationError` with the code
the core named ([`coreRefusal.ts`](src/keying/core/coreRefusal.ts)).

[`compareCanonicalStrings`](src/primitives/canonicalOrdering.ts) stays
TypeScript, because it runs inside `Array.prototype.sort` over values this
package holds; the core has the same order as `compare_canonical_strings` for
what it sorts. The signed-name rule
([`signed_name.rs`](../core/crates/tearleads-core/src/keying/signed_name.rs))
and the signer-name parser
([`artifactSigner.ts`](src/keying/core/artifactSigner.ts)) are the core's too.
The document plaintext HMAC stays on WebCrypto: its key is not extractable.

## Test fixtures

The `*-test-fixtures` entry points (for example
`@tearleads/crypto/container-access-test-fixtures`) build signed artifacts for
other packages' tests. Production source must not import them.

## Tests

```sh
bun run --cwd packages/crypto test
```

`bun run --cwd packages/crypto test:principal-history` runs the principal
history availability boundary test on its own.
