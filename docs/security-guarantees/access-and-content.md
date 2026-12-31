# Security Guarantees: Access And Content

Part of [security properties](./properties.md) in the
[security guarantees](../security-guarantees.md).

## Signed Access Manifests

[Access manifests](../keying-design/access-manifests.md#signed-access-manifests)
are deterministic, signed commitments to the access state used for key
derivation:

- container manifests include container identity, parent edge, metadata
  document identity, direct grants, referenced principal heads, referenced user
  device heads, predecessor hash, and key target hash;
- [document link-set manifests](../glossary/access.md#document-link-set-manifest)
  include document identity, linked containers, predecessor hash, and key
  target hash;
- attachment, document, and blob [key targets](../glossary/keys.md#key-target)
  are derived from verified manifests rather than API-provided recipient lists.

### Attachment And Purge Verification

- **Attachment binds vs. detaches:** Clients verify
  [attachment bind](../glossary/content.md#attachment-binding) events at
  referenced membership. Detach events are verified only by the API: no
  client-consumed projection serves them (the attachments listing returns live
  bindings and their bind events), so a detach is observed as the binding's
  absence rather than as an event the client checks. Clients commit writes to
  the verified manifest hash and derived target hash; projection hashes are
  cache keys, not authorization sources.
- **Document purge:** Requires a signed terminal event, verified admin
  authority, the organization that this device knows the document in, and an exact
  local document pin or a signed chain from a pin or genesis. So a server
  cannot remove a local copy with people, folders or an organization of its own
  making. If this device has pinned a later head on the
  [authorizing path](../glossary/access.md#authorizing-container-path), the
  folders must still be in the same place and the signer still an admin there;
  otherwise the copy stays. Both are rechecked inside atomic teardown (see
  [document purge verification](../sync/document-purge-verification.md)).
- **Purge selection:** Deleting a folder or emptying the Trash signs a purge only
  for a document whose verified head is still in the selection, below a Trash with
  a signed slot if it was shown in one. An old or false listing cannot widen the
  selection ([before a purge is
  signed](../sync/document-purge-verification.md#before-a-purge-is-signed)). A
  server that withholds a newer head from this device can still have the device
  sign for the older one, but the API refuses that purge unless it is dishonest
  too. An empty folder is deleted the same way: the client signs its verified
  path, and only if the expected folder is on it.

### Parent Pins, Path Citations, And Lineage Floors

A container manifest pins the parent manifest it was created or moved under,
and successor manifests inherit that pin, so the pin does not say which
ancestor heads a later grant, revoke, or [rekey](../glossary/keys.md#rekey) was
authorized under. Every event therefore signs its exact path citations:

| Artifact | Signed Citation Scope | Verification Rule |
| --- | --- | --- |
| **Container events** | Manifest hashes of the authorizing path committed against (API requires current heads at commit) | Client authorizes the signer against cited heads rebuilt root-to-parent from served bundles, never against whatever path the server pairs with the manifest. Each served path must be a root-to-leaf chain of parent edges checked by container id. |
| **Document link-set & attachment events** | Exact signed full-path citations (including for a document head new to this device); every cited path must belong to a linked container or explicit link/unlink target (including ancestor evidence already in those paths) | Document link-set heads and history (and their dependency paths, without checkpoint enforcement) are verified at referenced membership; attachment bind events likewise use referenced membership when read and **current** membership when submitted. A checkpoint-enforced current path cannot replace an event's cited ancestor. |
| **Document & blob write headers** | Sorted, unique union of full authorizing container paths; every cited path must belong to a linked container (or explicit link/unlink target) and match the manifest head committed by the matching content-key target | API requires exact current paths at submission and retains cited bundles with ciphertext. Historical reads reconstruct those signed paths using group membership at each cited head (neither original parent pins nor newer group snapshots replace write-time authority). One writable linked path proves access; key targets cover all linked containers. Runtime tests cover scope and target matching; the bounded [`ContentWriteAuthority`](../../formal/tla/document-sync/ContentWriteAuthority.md) model assumes verified citations and checks historical membership and submission freshness, with negative controls for both. |

**Lineage-floor invariant:** For every ancestor, a head must cite a head that
is, or descends through verified predecessors from, the head an earlier signed
statement already established — so neither an older head nor a same-epoch fork
of that ancestor can authorize a later child event, nor can a citation set mix
an older or forked ancestor with a descendant whose own signed citations prove
a newer ancestor exists. Both client and stored-document verification enforce
these lineage floors while keeping consistent historical snapshots valid.

### Semantic-Currentness And Late-Delivery Residual

- **No semantic-currentness witnessing:** A new-to-device document head,
  content-write header, or attachment binding signed by a since-revoked member
  can be accepted at its complete historical citations (including a content
  write whose target leaf has not advanced), because that shape is
  indistinguishable from an honestly delayed head. The API enforces current
  paths at commit; clients do not claim to distinguish it from a later
  server-assisted forgery (and Option A transparency witnessing proves logged
  inclusion/prefix consistency rather than inline cold-start currentness; see
  [transparency ADR](../keying-design/transparency-adr.md#guarantees-and-non-overclaiming-boundaries)).
  Existing document checkpoints still reject rollback and forks.
- **No forced current-head citation on unseen successors:** Neither container
  nor principal-policy verification requires a successor new to a device to
  cite the authority's served current head. Refusing that shape would prevent
  every device holding the descendant from superseding its head without another
  device's help. The API refuses forgery at commit, and the lineage floor above
  makes the next legitimate event on the descendant final; the residual is that
  a member revoked at an ancestor colluding with a compromised server can keep
  authority over a descendant until that next event (narrowed by best-effort
  re-citation below).
- **Opposite disagreement is refused:** On a checkpoint-enforced current path,
  the client *does* refuse a served current ancestor head that does not descend
  from a head a child's signed event cites — that proves a stale or forked
  ancestor regardless of what the server calls current.

## Held descendant re-citation

Container mutation workflows (share, revoke, rekey, and move), ancestor KEK
repairs, and atomic group-policy rematerializations run a bounded best-effort
descendant re-cite pass after exact acknowledgement, isolating failures so the
committed mutation still stands. `container.recite` changes only the
access-manifest head: grants, parent pins, key epochs, keyrings, and wraps stay
unchanged, and the API checks current paths and principal policies under the
mutation locks requiring admin authority.

### Triggers, Pinning, And Bounds

The SDK reconstructs held paths from parent IDs, checks each against its
durable checkpoint, calculates current admin access locally using crypto access
rules (so self-revocation skips descendants locally and a server cannot obtain
an unauthorized signed re-cite), and signs complete path citations
parent-first. Mutation lifetime pins a monotonic internal session generation so
logout/login expires pending work even if no guard observes the intermediate
state. Each planned policy must match its durable checkpoint before signing and
submission, and the acknowledgement transaction rechecks those exact policy
pins and every cited container checkpoint before advancing the descendant so
concurrent revocations cannot turn stale evidence into a locally accepted head.

| Budget / Limit | Value | Purpose & Enforcement |
| --- | --- | --- |
| Held container heads per executor | `256` (shared across locked wrappers and orgs; snapshots remain org-scoped) | Bounds local descendant-recitation candidate cache |
| Held verified policies per executor | `512` | Bounds local policy cache used by re-citation planning |
| Re-citation admission cap | Prior container epoch `< 512` (cannot reset via rekey; not history compaction) | Leaves at least 512 ordinary same-key mutations before the 1,024 write-history bound; SDK skips signing and API rejects independently |
| Same-KEK write-history walk bound | `1,024` manifests/container ([`MAX_SAME_EPOCH_MANIFEST_HISTORY`](../../packages/api/src/access/shared/internal/containerManifestBindingHistory.ts), constant-size SQL rows + one overflow sentinel + duplicate-hash check) | Document and blob writes walk each ancestor's same-KEK manifest history to validate key bindings (covering ordinary grant, move, and recite events alike); [fails closed](../glossary/access.md#fail-closed) and requires a rekey beyond the bound (starting a new same-KEK run without compacting the writer-projection chain). Persisted histories above the bound are refused, and bounds tests cover refusal and post-rekey recovery; see [limits-hard.md](../limits-hard.md#container-keying). |
| Pass bounds & isolation | Max `8` attempts per pass, capped by the workflow's remaining HTTP step budget (reserving headroom for follow-up steps) | Advisory engine bound, not an API rate limit (server rate limiting is not provided; see [open bounds](../limits-soft.md#open-bounds)); never fetches subtrees/policies, never retries, skips paths whose local parent disagrees with the signed parent because of an unsynced local create/move intent, and isolates recite failures (savepoint rollback on synchronous paths; dropping the remaining org batch while keeping earlier accepted recites in resumable `RepairDocumentAncestorsStep`) with keying security-incident logging so committed mutations are never undone |

### Write Amplification And Cursor Scope

- **Listing cursor isolation:** Local listing cursors use one
  cross-organization root feed and globally unique container IDs for
  child/document feeds, matching API scope. Organization purge clears the
  global root cursor and its owned feeds without touching other organizations'
  feeds, so viewing a foreign shared container cannot leave a stray cursor in
  the viewer's namespace.
- **Per-event amplification:** Every successful re-cite permanently adds one
  manifest to the descendant's history (verified by clients and by the server
  when no valid verification marker exists), advances
  `metadataAccessStateHash` (invalidating the organization grants lane and
  emitting a container hint without eviction), advances `containers.updatedAt`
  (re-emitting the container in incremental lists), and clears the authoring
  client's writer-projection caches (up to eight times in a full pass). A full
  eight-attempt pass can therefore add eight organization-wide refreshes to one
  user mutation; these invalidations are not batched, and the per-pass cap and
  pacing bound amplification rather than the total cost of later reads or
  refreshes. Because each re-cite is an independent HTTP transaction whose
  cursor must commit with its new manifest, this is a bounded
  one-mutation-per-held-descendant cost rather than a batched notification
  protocol. Server rate limiting is not provided, so an authorized admin using
  a custom client can fill the allowed history budget quickly and permanently
  increase read cost.

### Best-Effort Failure Semantics

- The cap, overlap, eviction, missing evidence, stale policies, conflicts, and
  cancellation can leave descendants untouched.
- Rematerialization scopes held policies and authors to each signed plan's
  organization (which may differ from the caller's current organization), while
  the one-active-pass guard remains connection-wide, so a mixed-organization
  batch can leave other organizations' descendants for a later pass.
- Acknowledgements contradicting the signed plan are reported through the
  host's security-incident reporter without advancing the descendant
  checkpoint; network refusals remain best effort and do not become integrity
  incidents.
- Re-citation adds no dependency on another device's cache and no new read-time
  currency rule: it narrows the residual authorization window when it succeeds,
  without rekeying descendants or promising post-revocation confidentiality.

## Content Confidentiality

Encrypted document, [blob](../glossary/content.md#blob), and metadata content
remains confidential from a server that only has stored ciphertext and wrapped
keys. The server needs a recipient private key, a principal secret key, or an
object DEK to decrypt.

### Wrapping Suites And Epoch Artifacts

| Layer | Suite & Binding | Integrity & History Mechanism |
| --- | --- | --- |
| **Content records** (documents & blobs) | `aes-256-gcm-hkdf-sha256-record-key` ([cipher-suites.md](../cipher-suites.md#aes-256-gcm-symmetric)) | Per-record HKDF key + signed write header; applies only to document and blob payload records. |
| **Document content-key wraps & bundles** | `tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek` to `containerKeyPublicKey` (HKDF-SHA-256 + AES-GCM; canonical AAD binds suite, object, epoch, target, pubkey fingerprint) | Because ML-KEM wrapping does not authenticate the wrapper, every epoch carries a writer-signed `SignedDocumentContentKeyBundle` (ML-DSA-87 over epoch, `contentKeyCommitment`, opening `linkSetManifestHash`, `openingContainerManifestHashes`, `authorizingManifestHashes`, bridge hash, keyring hash); clients verify signer write/admin authority and opening KEK-epoch bindings before checking unwrapped DEKs against `contentKeyCommitment`, blocking server-planted DEKs. They do so for the current bundle and for the older bundles of a pull. They do not refuse a second validly signed key for an epoch, because a writer makes the key of a lost epoch again [after a restore](../developer/operations/disaster-recovery.md#restoring-the-database-to-an-earlier-point). A bundle may be served for a later link set than the one it was signed for only if nothing but links lies between them: no content key outlives an unlink; epochs read from the DEK log are checked by commitment and bridge only. Before an edit is encrypted, a client compares the bundle's link set and targets with the verified manifests, not with the server's unsigned `documentKekTargets`, and rotates first if a linked container's key or state changed; the target hash in its signed write header comes from those manifests too. Rotated epochs (`>= 2`) persist write-once [predecessor bridge](../glossary/keys.md#document-dek-predecessor-bridge) + fixed-width [sealed keyring](../glossary/keys.md#document-dek-keyring) (`O(1)` cold history without rotation baselines); on a poisoned keyring or bridge, retained wraps and `GET /documents/{documentId}/dek-log` (`WrapBackstop`, [`DocumentKeyringReachability.tla`](../../formal/tla/document-sync/DocumentKeyringReachability.tla)) preserve recovery for retained members and repair the keyring on the next honest rotation. |
| **Blob content-key wraps** | `tearleads.blob.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek` to `containerKeyPublicKey` | Relies on signed `WriteHeader` `ciphertextHash` and AEAD decryption, keeping forged wraps an availability fault rather than plaintext forgery. |
| **Container KEK wraps & rotations** | ML-KEM-1024 + AES-GCM to principal key or derived parent KEK public key; predecessor bridge (`tearleads.container-kek-wrap.aes-256-gcm-predecessor-kek`) and sealed keyring (`tearleads.container-kek-keyring.aes-256-gcm-current-kek`) | Rotations sign both artifact hashes; AES-GCM binds container and epoch ids; server enforces exact sealed-keyring length formula; epoch `n` keyring opens to `n - 1` commitment-verified entries (omission, reordering, padding fail closed). Current-epoch reads stay unaffected by keyring failure while `GET /containers/:id/kek-log` rebuilds via bridges and ordinary `container.rekey`. |

- **Cross-boundary multi-linked disclosure:** For documents linked across
  access boundaries, `linkedContainerPublicPaths` (authorized writers only) and
  supporting history disclose co-linked structural manifests (`directGrants`,
  principal/device heads, `metadataDocumentId`, parent pins,
  `containerKeyPublicKey`) and public policy evidence for genesis verification
  — never cleartext names, KEKs, wraps, sealed keyrings, or mutation authority.
  Read-only readers receive signed structural manifests cited by historical
  `signedBundle`s via `documentContainerManifestHistory` under the same
  boundary.
- **History-inclusive tradeoff:** Sealing prior KEKs widens key-compromise
  scope to retained historical content without weakening forward revocation,
  and exposes retained-history metadata (rotation count, epoch ids/numbers,
  manifest hashes, parent pins) to current members even when unable to unwrap
  ancestor KEKs.

### Malicious-Writer Poisoning And Recovery Backstop

The server validates signed rotation artifacts' shape, length equality, and
hash commitments but cannot validate their plaintext without a KEK. A malicious
authorized writer can therefore sign undecryptable ciphertext and deny access
to predecessor history. This is an explicit availability limitation with a
bounded blast radius, not a confidentiality bypass:

- A poisoned keyring is rebuilt from the write-once bridge log.
- A poisoned bridge orphans only epochs below it for members who joined after
  it, because cross-epoch recipient wraps are retained forever (a stated
  protocol invariant) so any member present at an earlier epoch can recover
  that epoch's KEK from server state alone and re-anchor a repair rekey
  ([`KeyringReachability.tla`](../../formal/tla/container-keying/KeyringReachability.tla)).
- Supported clients generate fresh successor keys and round-trip both artifacts
  before sending a mutation.

![Container KEK recovery tiers: O(1) sealed keyring snapshot, write-once predecessor bridge walk on GET /containers/:id/kek-log, and retained cross-epoch wrap backstops.](../diagrams/container-kek-recovery.svg)

That recovery backstop is bounded by which envelopes the kek-log serves.
Principal key rotations and membership changes atomically rematerialize every
retained group container grant against the new current principal head:

- **Group key rotated, member still authorized:** The replacement container
  wrap names the current group head, so a fresh client resolves it through the
  current verified group policy with no historical principal key.
  **Recoverable.**
- **Member removed from the group:** Replacement wraps are not readable by the
  removed user. **Not recoverable while unauthorized.**
- **Member later re-added:** The user receives the current group key and the
  retained container grant is rematerialized against the current head, so a
  fresh recovery-key login recovers the container without another user's repair
  action. **Recoverable.**
- **Group deleted:**
  [`deleteOrganizationGroupRows`](../../packages/api/src/workflows/organizations/groups/groupDeletion.ts)
  purges encrypted payloads and member envelopes while retaining signed public
  state and committed membership/grant projections for terminal purge proofs.
  **Permanently unrecoverable from server state**, by design (not a client-side
  erasure guarantee if a client cached the key while authorized).
- **Anchor caps:** The per-epoch envelope cap and principal-scope cap rank
  candidates by identity, not resolvability, so a requester with a very wide
  principal set can be served unopenable envelopes while an openable one sorts
  past the cap. Direct user envelopes and parent-container envelopes are scoped
  outside the principal cap and rank ahead of principal envelopes, so anchors
  needing no policy state are never crowded out.

### Container KEK v2 Material Commitments

All container KEK epochs use a `tearleads.container-kek.v2.sha256:<hash>` id
committing to the container id, numeric key epoch, and derived ML-KEM wrapping
public key. Public verifiers bind the advertised public key to that id; KEK
holders independently derive the key from decrypted material before wrapping
document or blob content keys. Only the v2 commitment format is accepted. When
clients use verified principal policy bundles, a forged group or organization
policy state fails closed before the client unwraps a principal-addressed
object envelope.

## Local At-Rest Key Wrapping

The SDK [local keyring](../glossary/keys.md#local-keyring) wraps the
account-root secret in a host-facing manifest and derives SQLite, blob-store,
identity-persistence, and custom-purpose keys from it:

- Confidentiality depends on the host
  [`WrappingKeyKeystore`](../../packages/client-sdk/src/client/localKeyring/types.ts)
  (browser, desktop, iOS, or Android secure storage); exported memory
  keystore/manifest stores are test/development helpers only.
- The wrapped envelope binds purpose and normalized scope as authenticated
  context so one namespace, account id, or signing fingerprint cannot unwrap
  under another.
- Optional PIN-code mode wraps the inner envelope under a PBKDF2-SHA256/AES-GCM
  key derived from the PIN, requiring both the host wrapping key and PIN on
  reopen (the default browser keyring uses no PIN).
- This protects local database and blob keys at rest without changing
  server-side authorization, signed manifest verification,
  [content-key bundle](../glossary/keys.md#content-key-bundle) validation, or
  remote ciphertext confidentiality.
