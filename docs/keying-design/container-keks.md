# Keying Design: Container KEKs

Part of the [keying design](../keying-design.md).

## Container KEK Hierarchy

Each container has a current container KEK epoch wrapped to:

- direct user identity/device encapsulation key epochs;
- group or organization principal key epochs;
- the parent container KEK epoch when inherited access should flow downward.

Documents and blobs wrap content keys to current container KEK targets, not
directly to every effective user.

![Container KEK hierarchy: user and group key epochs wrap parent container KEKs, child container KEKs wrap to parent derived public keys so ancestor shares flow downward, and document and blob content keys wrap only to current container KEK targets.](../diagrams/container-kek-hierarchy.svg)

### Why Parent KEK Edges Exist

If child containers always wrap their KEK to the parent container KEK, an
additive share on an ancestor can be one new wrap of the ancestor KEK. The new
recipient follows the existing KEK chain to descendant content. That is the
main fanout win.

> **Blast-radius tradeoff:** Compromising an ancestor KEK compromises the
> subtree that inherits from it. That matches inherited access semantics, but
> the ancestor KEK must be treated as the blast-radius boundary.

### Container Key Epoch Database Row

```ts
type ContainerKeyEpoch = {
  id: string;
  containerId: string;
  keyEpoch: number;
  accessManifestHash: string;
  parentContainerKeyEpochId: string | null;
  predecessorContainerKeyEpochId: string | null;
  predecessorBridgeVersion: number | null;
  predecessorBridgeSuite: string | null;
  predecessorBridgeIv: string | null;
  wrappedPredecessorKey: string | null;
  keyringIv: string | null;
  sealedKeyring: string | null;
  createdByEventHash: string;
  createdByManifestHash: string;
  createdAt: string;
};
```

Every epoch after the first stores two immutable rotation artifacts, both
committed by hash in the signed move, rekey, or revoke event so server-side
ciphertext substitution is detectable before decryption. Initial epochs have
every rotation-artifact field `null`; later epochs populate all of them (a
database check constraint enforces the all-or-none shape).

| Artifact | Role | Write Semantics | Payload & Binding |
| --- | --- | --- | --- |
| [**Predecessor bridge**](../glossary/keys.md#container-kek-predecessor-bridge) | Ground-truth append-only log entry | Written once by the rotator (the only party guaranteed to hold both keys); never rewritten by later rotations | Immediately preceding KEK encrypted under the new KEK; AES-GCM AAD binds container id and both committed epoch ids; suite and version persisted per row |
| [**Sealed keyring**](../glossary/keys.md#container-kek-keyring) | Derived, rebuildable `O(1)` snapshot read path | Re-sealed on every rotation with the complete ascending predecessor history (entry ordinal `i` is key epoch `i + 1`) | Exact ciphertext length `8 + (n - 1) * 64 + 16` bytes for epoch `n`, enforced server-side before write and client-side after opening; every entry verified against its epoch id |

### Material-Committing Epoch IDs And Caches

Container KEK epochs use ids of the form
`tearleads.container-kek.v2.sha256:<hash>`. The domain-separated hash commits
to version 2, the container id, numeric KEK epoch, and the canonical ML-KEM
wrapping public key deterministically derived from the 32-byte KEK. Only the v2
format is accepted.

- **Servers and child-only writers** verify the published public key against
  this commitment without an ancestor secret.
- **KEK holders** derive that same public key from recovered material and check
  the commitment independently.

To bound repeated ML-KEM derivations without retaining secrets, the shared
crypto package keeps two process-local caches indexed by an HMAC token of the
key bytes derived from a non-extractable HMAC key generated once per process
(so tokens cannot be correlated across runs; temporary copies and token buffers
are zeroized):

| Cache | Bound | Indexed By | Retained Material |
| --- | --- | --- | --- |
| Wrapping public-key cache | 128 entries | Container id + HMAC token | Derived public keys only (no KEKs, private keys, or seeds) |
| Material-id commitment cache | 65,536 entries | Container id + numeric epoch + HMAC token | Public v2 material-id commitments only |

### Signed Parent Citations

Every epoch-creating child event carries an explicit signed parent citation.
`container.rekey` and `container.revoke` include `parentManifestHash` in their
bodies, naming the current parent used to wrap the new epoch (`null` for
roots).

- The derived state retains that citation for historical recovery.
- Selection uses that exact hash; withholding the cited head causes a
  missing-dependency refusal.
- The crypto verifier also handles two cited heads of the same parent as
  defense in depth; the API and SDK reject such duplicate-container dependency
  lists.

### Container Key Wrap Row

```ts
type ContainerKeyWrap = {
  containerKeyEpochId: string;
  recipientKind: "user" | "group" | "container";
  recipientId: string;
  recipientKeyEpochId: string;
  recipientKeyFingerprint: string;
  kemCipherText: string;
  wrappedKey: string;
  wrapManifestHash: string;
};
```

The `wrapManifestHash` binds the wrap to the manifest that justified it. A
client rejects wraps whose recipient key epoch, principal policy head, parent
container key epoch, or manifest hash does not match the verified graph, and
wraps that decrypt to different KEK material than the signed epoch id commits
to.

## Additive Versus Subtractive Changes

| Transition | Required Role | Manifest | Container KEK Epoch | Rotation Artifacts | Descendant & Content Impact |
| --- | --- | --- | --- | --- | --- |
| **Additive share** (`container.grant`) | Admin | Advances | Unchanged; adds wraps for existing KEK | None | Descendant document/blob content-key bundles untouched |
| **Subtractive revoke** (`container.revoke`) | Admin | Advances | New KEK epoch | Write-once bridge + re-sealed keyring | Carries owed descendant rekeys (proper ancestors of directly granted containers and multi-linked document containers plus those multi-linked containers; see [content-keys.md](./content-keys.md)); remaining descendants rekey lazily before future writes; old content bytes stay encrypted as-is unless re-encrypted |
| **Container move** (`container.move`) | Admin | Advances | Fresh successor KEK material and new epoch id (parent binding changed) | Write-once bridge + re-sealed keyring | Same carried-rekey and lazy descendant currency rule; old content bytes unchanged |
| **Key maintenance** (`container.rekey`) | Writer (or Admin) | Advances signed manifest head (updates KEK epoch only; grants and parentage unchanged) | New KEK epoch wrapped to exact current targets | Write-once bridge + re-sealed keyring | Materializes post-change descendant KEKs without changing access control; carries owed descendant rekeys when rotating an ancestor |

### Lazy Descendant Rekey And Write Enforcement

Lazy descendant [rekey](../glossary/keys.md#rekey) is acceptable, but writes
must [fail closed](../glossary/access.md#fail-closed): if a document write
targets a container whose current key epoch is still reachable through a
revoked ancestor key, a post-revocation descendant KEK epoch must be
materialized before the write is accepted.

![After revocation, a writer rotates the Team and Drafts keys parent-first and seals a fresh document DEK for the current targets.](../diagrams/descendant-rekey.svg)

That materialization is a key-maintenance transition, not an access-control
transition:

- A current writer may submit a signed `container.rekey` event when the event
  only advances the KEK epoch for the already-verified manifest and wraps the
  new KEK to the exact current targets. Admin rights are still required for
  grant, revoke, and move events.
- The API can coordinate the transaction and validate targets, but it cannot
  synthesize wrapped key material because it does not know the plaintext KEK.
- For committed KEK epoch ids, a client that unwraps server-supplied
  replacement material rejects it unless the material hashes back to the id
  signed in the manifest.

### Historical Reads Versus Current Writes

Reads and recovery projections may contain descendants pinned to historical
parent KEK epochs, whereas future writes always require current parent epochs
throughout the path:

- **Reads and recovery:** The verifier reconstructs a historical parent epoch's
  binding from the parent's complete verified signed manifest lineage,
  including its creation event's parent citation. Missing history, unrelated
  epochs, and forged bindings fail verification. The projection needs no
  additional historical epoch records; the current parent's sealed keyring
  supplies the historical key needed to open the child.
- **Writes:** Lazy descendant rekey must complete before accepting new content.
  SDK write planners enforce this before encrypting or wrapping new material,
  even when the API supplies a valid recovery projection. The API checks the
  full parent path before accepting new container epochs; parent-first repairs
  remain valid.

## History-Inclusive Access And Cost Model

Current access is history-inclusive. A newly admitted user receives only a
current recipient wrap, then opens the sealed keyring for every retained
historical KEK; reading history needs no old user or principal envelope.
Revocation remains forward-only because a user who possessed an old KEK may
retain it, but a current user does not depend on a retained device or an old
principal key to read retained history. Document content-key
[rotations](../glossary/keys.md#rotate) seal prior DEKs in their own
predecessor bridges and keyrings without rewriting document history.

> **Accepted metadata disclosure:** History-inclusive access exposes retained
> history metadata to every current member even before decryption — keyring
> size (and therefore rotation count), material-committing epoch ids,
> access-manifest hashes, and parent epoch references. Only the old plaintext
> KEKs and content remain sealed.

### Performance, Batching, And Epoch Cap

History delivery is **one round trip and one decrypt** regardless of rotation
count, whereas walking the bridge log needs one dependent unwrap per epoch.
Work still scales linearly with epoch count, but its shape is one bulk decrypt
plus independent entry checks in batches of 16 that yield to the event loop,
rather than a serial chain where each unwrap gates the next.

| Aspect | Behavior / Bound | Notes |
| --- | --- | --- |
| **Sealed keyring size** | `8 + (n - 1) * 64 + 16` bytes (~4 MB at cap) | Exact equality enforced; no depth cap and no truncation (`n - 1` entries required) |
| **Rotation cost** | 1 decrypt + 1 seal + 64 B per retained epoch | Rotator verifies every prior entry before re-sealing so honest rotations never launder poisoned history |
| **Cold v2 verification** | Linear; yields in batches of 16 | Each cache miss derives an ML-KEM public key; can take tens of seconds near the cap, and interleaved histories that together exceed the 65,536-entry commitment cache evict entries |
| **KEK-log snapshot cap** | At most 1 historical keyring per request | Bounds response size near the 4 MB ceiling |
| **Write-time epoch cap** | [`MAX_CONTAINER_KEY_EPOCH`](../../packages/validators/src/util/containerKekKeyringWire.ts) (`65,536`) | Runaway-rotation backstop enforced only when accepting a rotation — never against existing data, so retained ciphertext stays readable (see [limits-hard.md](../limits-hard.md#container-keying)) |

## Verification, Recovery, And Threat Boundaries

### Double-Checking Keyring Entries

Every keyring entry is checked twice on the read path:

1. **Ordinal material check:** verify that the recovered key derives the
   material-committing v2 id claimed for its ordinal.
2. **Signed-lineage check:** for any epoch named by the projection's signed
   material, verify that the entry matches that committed epoch id.

The second check stops a self-consistent forgery: a poisoned keyring can mint a
fresh key with an id that commits to it, which the first check alone would
accept. Rotations apply the same material check before re-sealing, so an honest
rotator never launders history it did not verify.

### Three-Tier Recovery Ladder

![Container KEK recovery tiers: O(1) sealed keyring snapshot, write-once predecessor bridge walk on GET /containers/:id/kek-log, and retained cross-epoch wrap backstops.](../diagrams/container-kek-recovery.svg)

A keyring that fails verification is a hard integrity failure for the affected
historical epochs, but it is **cache poisoning, not data loss**:

- The client reports the failure when an operation needs an affected epoch and
  retains its independently verified current KEK so corrupt history cannot
  brick current-epoch reads.
- Ground truth is rebuilt from the append-only bridge log served by
  `GET /containers/:id/kek-log`: walking the write-once bridges from the
  current KEK recovers every predecessor, each checked against its
  material-committing epoch id.
- Repair is an ordinary `container.rekey` whose keyring is sealed from the
  rebuilt entries; the poisoned artifact stays on record, attributed to the
  signed event that committed it.

Because the bridge log has no repair story of its own, it is never rewritten. A
bridge that fails to decrypt severs log-based recovery for the epochs below it,
but every epoch's recipient wraps are retained forever (cross-epoch wraps are
never deleted; this is a stated protocol invariant, not an implementation
accident) and are served by the kek-log alongside the bridges to backstop a
broken link.

| Failure Scenario | Current-Epoch Reads | Historical Recovery Path | Documented Bound / Error |
| --- | --- | --- | --- |
| **Poisoned sealed keyring** | Unaffected (current KEK verified independently) | Walk write-once bridges on `GET /containers/:id/kek-log`, then repair via `container.rekey` | Poisoned artifact remains on record attributed to its signed event |
| **Poisoned bridge (direct user wrap at epoch `i`)** | Unaffected | Member recovers `K_i` from their retained epoch-`i` direct user envelope (untouchable by later writers) plus identity keys, then re-anchors a repair rekey | Recovers `K_i` (and earlier epochs whose bridges remain intact) |
| **Poisoned bridge (group / org wrap at epoch `i`)** | Unaffected | Resolves only if the principal secret key for epoch `i` is locally held or in current principal-policy bundles | After principal rotation a pristine client cannot unwrap older envelopes, and deleted groups erase theirs; fails closed with [`HistoricalWrapUnavailableError`](../../packages/client-sdk/src/data/documents/shared/containerKek/keyringRebuild.ts) (`principal-key-unreachable`; see [protocol-specification.md](../protocol-specification/container-access.md#container-access-and-kek-protocol)) |
| **Sole-ever member destroys own history** | Current KEK only (if still held) | None | Wholly unrecoverable for destroyed historical epochs |

[`formal/tla/container-keying/KeyringReachability.tla`](../../formal/tla/container-keying/KeyringReachability.tla)
model checks this composition: the log alone recovers everything while bridges
are intact, severance damage is bounded to epochs below the broken link, an
honest current keyring implies full recoverability, and retained wraps backstop
a poisoned snapshot.

### Malicious-Writer Availability Boundary

The server validates artifact shape, length equality, and hash commitments, but
it cannot prove that sealed rotation artifacts decrypt to the keys their ids
commit to.

- An authorized writer that deliberately signs well-formed but undecryptable
  ciphertext can deny access to older history up to the recovery limits above.
- Supported clients round-trip both artifacts while constructing mutations, but
  this is not an availability guarantee against a malicious writer.
- Database backup only repairs later storage damage; it cannot repair
  deliberately invalid ciphertext that was originally accepted.
