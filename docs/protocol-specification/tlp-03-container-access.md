# TLP-03: Container Access & KEK Protocol

Part of the [protocol specification](../protocol-specification.md)
(`draft-tearleads-protocol-00`). Normative keywords follow `TLP-01`
([tlp-01-foundations.md](./tlp-01-foundations.md#status-and-normative-conventions)).
For the consolidated container grant (`read`, `write`, `admin`) and built-in
grant matrix, see
[permissions.md](../permissions.md#container-access-grants).

## Container Access And KEK Protocol

### System Slots And Destination Adoption (`TLP-03-R01` – `TLP-03-R02`, `TLP-03-R14`)

- **`TLP-03-R01` (Immutable `systemSlot`):** [Container](../glossary/access.md#container)
  create bodies and manifest structural state **MUST** carry a nullable
  `systemSlot`. A non-null `systemSlot` is signed, immutable, and **MUST** be
  allowed only on a root child created by a root administrator (normal children
  may still be created by writers). Composite create requests **MUST** repeat
  the exact signed value. Root and system containers **MUST NOT** move, keeping
  their roles and parent identity stable across later
  [grants](../glossary/access.md#grant), recitations, and
  [rekeys](../glossary/keys.md#rekey).
- **`TLP-03-R02` (Verified destination classification):** Before adopting a
  listed root or system destination, clients **MUST** verify its writer
  projection and take its parent edge, metadata document id, and `systemSlot`
  from the signed manifest. Pre-login content **MUST** merge only into the
  session root id with a signed parentless manifest in the session organization
  (the login response naming that root id, or `null` after purge, does not
  authenticate its role). Shared system containers remain valid destinations.
  Projection `GET`s require read access while signed mutations enforce their
  own write/admin authority; destination classification verifies signed history
  without advancing write checkpoints.

  The same holds for every folder a listing names. A listing is unsigned, so a
  client **MUST** keep the `systemSlot` and metadata document id it lists as a
  claim, and store them as the folder's own only from a manifest that passed
  verification and is not older than the folder's checkpoint. Until then the
  folder is an ordinary one. A listing **MUST NOT** take away a role or a system
  folder's parent that was verified before, or a name document that was verified
  and read. Until it was read, the next signed manifest corrects a listed
  replacement. While a listed system folder under the session root is unproven,
  a client **MUST NOT** create or upload a second folder for that role. If the
  signed manifest names another metadata document than the listing did, the
  client **MUST** read the signed one and **MUST NOT** show the other's text as
  the folder's name. Only the binding of folder and document is signed: a rename
  is an update inside that document and needs no new manifest.

  A listing also **MUST NOT** move a folder whose signed parent the client has
  verified. If it lists the folder under another parent, the client **MUST**
  leave the folder in its signed place and owe a read of its manifest, and move
  it once a verified manifest names the new parent. The read stays owed while
  the newest verified manifest does not name the listed parent, unless a later
  listing agrees with that manifest. A folder that is new to the client is shown
  where it is listed until its first manifest arrives. A folder that the user is
  creating or moving stays where the user put it until that has settled, and a
  cancelled move takes it back to its signed place.

  Until the two agree, a permanent deletion of a folder or of the Trash **MUST**
  leave out the listed folder and all that is in it. The deletion of a single
  document is checked against that document's freshly read manifest instead. A
  folder that is empty on the server may be deleted, as nothing is lost with it.
  If the signed parent is removed meanwhile, the client **MUST NOT** remove the
  folder with it, unless the listed parent is removed as well: the server lists
  a moved folder only once.

  If a verified manifest takes away a role that the client had stored, the
  client **MUST NOT** encrypt or send anything that was queued for the folder
  because of that role. A queued move is undone and shown with the code
  `folder_role_refuted`. A document that the server has not seen is held with
  the same code, stays visible, and moves to the folder that has the role once
  the client holds one.
- **`TLP-03-R14` (One folder per system role):** A system folder's slot is a
  keyed derivation, and an account's installs do not all hold the same key: a
  first launch keys the Contacts slot with the root signing key, and every
  enrolled install keys it with the epoch-1 user encryption key, which a paired
  install holds without the root key. The API indexes folders by slot: it
  refuses a second folder on a slot (`409` with `systemSlotTaken`), and
  **MUST NOT** be relied on to refuse one on the other slot. A client
  **MUST** therefore upload a system folder only on the current slot. A copy
  it made on the earlier slot, before the account had its keys, is moved to
  the current slot first with its id and documents; it can move only while it
  has never been uploaded and no create of it is queued. Two clients that
  upload the folder at the same moment then name one slot: the API accepts
  one, and the other folds its copy into the listed folder. An account whose
  folder is already on the earlier slot keeps it. A signed-in client **MUST**
  list the session root's children before it creates a system folder locally
  and again before it uploads one, and **MUST** use a listed folder on any
  slot it derives for that role instead. Only a listing of that root's child
  lane that the client recorded as drained after the decision began counts: a
  request that failed, or a crawl of other lanes that was already running,
  says nothing about what the root holds. A client that cannot derive an
  earlier slot recognises a Contacts folder on it by its name, and **MUST
  NOT** create or upload Contacts while a listed system folder's metadata, and
  so its name, has not downloaded. A local-only copy on another slot than the
  account's folder **MUST NOT** be uploaded; its documents move into the
  account's folder once the client has verified that folder's role, and the
  copy is removed in the same step. A listing that did not complete, or that
  was refused, leaves the answer unknown: the client creates nothing and asks
  again after a pause that doubles up to one minute, and no other device's
  write is needed for the listing to succeed. Every signed-in Contacts creator —
  including system bootstrap (the sole UI creator of Contacts) and browser/CLI
  seeders — **MUST** uphold this current-slot rule without falling back to the
  earlier slot, and a pre-auth local copy sitting directly under a kept account
  root **MUST** fold into an account's listed twin on the same `systemSlot`
  once that twin's creator signature is verified (a copy on a different slot
  follows the rules above;
  [`SystemSlotVersions.tla`](../../formal/tla/local-trust/SystemSlotVersions.md),
  [`SystemSlotFold.tla`](../../formal/tla/local-trust/SystemSlotFold.md),
  [`SystemSlotFold.lean`](../../formal/lean/Tearleads/Sync/SystemSlotFold.lean)).

### Signed Container Mutation Routes (`TLP-03-R03` – `TLP-03-R04`)

| Route | Request Schema | Notes & Structural Carry Cap |
| --- | --- | --- |
| `POST /containers/with-metadata-document` | Wraps [`ContainerMutationRequest`](../../packages/validators/src/request/container.ts) + [`DocumentCreateRequest`](../../packages/validators/src/request/document.ts) + optional `initialMetadataSync` | Seed follows [document create seed](../sync/document-link-and-sync-protocol.md) rules; direct grants subject to 1,024-node carry ceiling |
| `POST /containers/:containerId/share` | `ContainerMutationRequest` | Enforces 1,024-node carry ceiling under org lock (`409 container_carried_rekey_limit_reached`), including group policy grant additions |
| `POST /containers/:containerId/revoke` | `ContainerRotationRequest` | Adds optional carried `containerRekeys[]` (up to [`MAX_ROTATION_CONTAINER_REKEYS`](../../packages/validators/src/util/containerKekKeyringWire.ts) = `256`) or mutually exclusive `carriedRekeyStageId` (up to `MAX_STAGED_CARRIED_REKEYS` = `1,024`); never refused by carry ceiling; requires full owed closure |
| `POST /containers/:containerId/rekey` | `ContainerRotationRequest` | Same carried closure and `carriedRekeyStageId` rule; never refused by carry ceiling |
| `POST /containers/:containerId/move` | `ContainerRotationRequest` | Subtree move under non-root parent enforces 1,024-node carry ceiling; accepts inline `containerRekeys[]` or mutually exclusive `carriedRekeyStageId`; requires full owed closure |
| `POST /containers/:containerId/recite` | `ContainerReciteRequest` | Advances manifest head only; cites previous head and current path |
| `POST /containers/carried-rekey-stages` | [`CreateCarriedRekeyStageRequest`](../../packages/validators/src/request/carriedRekeyStage.ts) | Opens an uncommitted carried-rekey stage (`201`, up to `1,024` unique `expectedContainerIds`, `15 min` TTL, per-user cap `4`, per-org cap `8`) bound to `container_rotation` (requires write access on `targetContainerId`) or `principal_policy` (requires org admin); invisible until promoted |
| `GET /containers/carried-rekey-stages/:stageId` | — | Returns owned stage progress (`stagedContainerIds`, `missingContainerIds`) and parent-first `staleContainerIds` (direct heads, cited policies/device epochs, and cascading staged parent citations) |
| `PUT /containers/carried-rekey-stages/:stageId/chunks` | [`UploadCarriedRekeyStageChunkRequest`](../../packages/validators/src/request/carriedRekeyStage.ts) | Idempotently upserts 1 to `64` signed `container.rekey` entries into an owned unexpired stage for initial upload or parent-first re-signing; returns updated status |
| `DELETE /containers/carried-rekey-stages/:stageId` | — | Abandons an owned uncommitted carried-rekey stage (`204`), cascading its entries immediately |

- **`TLP-03-R03` (Required mutation artifacts):** Every signed container
  mutation request **MUST** carry:
  1. signed `event` and typed `body`;
  2. `expectedManifestHash` (never the manifest itself — the API derives the
     manifest from the event and stored state and **MUST** refuse any hash
     mismatch);
  3. optional manifest citation lists (`previousManifestRef`,
     `previousContainerPathRefs`, `parentContainerPathRefs`,
     `destinationParentContainerPathRefs`, `containerManifestHistoryRefs`) of
     `{containerId, manifestHash}` naming stored manifests — a list **MUST
     NOT** cite one manifest twice, and history **MUST** cite only the mutated
     container named by `previousManifestRef` (violations **MUST** reject with
     `400` before reading citations; history loads in one bulk read);
  4. `principalPolicyRefs`: `{principalType, principalId, version, stateHash}`
     heads (at most `4,096`,
     [`MAX_CONTAINER_PRINCIPAL_POLICY_REFS`](../../packages/validators/src/util/containerLimits.ts)),
     never inline policies;
  5. a container key epoch and KEK wraps for derived recipient targets (direct
     users, [managed principals](../glossary/principals.md#managed-principal),
     or parent container KEK);
  6. required nullable
     [predecessor bridge](../glossary/keys.md#container-kek-predecessor-bridge)
     and [sealed keyring](../glossary/keys.md#container-kek-keyring) (`null`
     for creates and same-epoch mutations; both populated and hash-committed in
     the signed event body for every KEK rotation);
  7. `parentKekRef` (`{containerId, containerKeyEpochId, keyEpochHash}`) citing
     the parent's current KEK epoch for child containers (API loads from its
     store and **MUST** refuse any other epoch with
     `409 container_mutation_state_stale`), plus optional direct user recipient
     keys.
- **`TLP-03-R04` (Server citation & policy verification):** The API **MUST**
  verify the signed event, derive the manifest, verify every referenced
  principal policy head (refusing stale heads with `409 principal_policy_stale`
  plus readable current heads, and authorizing from its own verified copy whose
  `stateHash` pins projection and grant roots), resolve every cited manifest
  from its own artifacts (re-verifying stored bundles because database rows are
  not a trust boundary; refusing missing hashes or mismatched `containerId`
  with `409`), require `previousManifestRef` and every path element to be
  current heads, require `event.dependencyManifestHashes` to equal the cited
  hashes, pin the derived manifest to `expectedManifestHash`, and verify
  derived recipient targets and container KEK state.

## Rotation Verification And KEK Log

- **`TLP-03-R05` (Rotation artifact checks):** For every KEK rotation, the API
  **MUST** verify that:
  1. the predecessor bridge connects the stored current epoch to the exact
     proposed next epoch;
  2. the sealed keyring is sealed to the new epoch with exact byte length
     `8 + (n - 1) * 64 + 16` for key epoch `n` (over- and under-length both
     rejected);
  3. both artifact hashes equal the hashes signed in the event body;
  4. the proposed epoch does not exceed
     [`MAX_CONTAINER_KEY_EPOCH`](../../packages/validators/src/util/containerKekKeyringWire.ts)
     (`65,536`; see [limits-hard.md](../limits-hard.md#container-keying)).
- **`TLP-03-R06` (History-inclusive delivery & rebuild log):** Writer
  projections are gated by current access and **MUST** return the sealed
  keyring for each path epoch (`null` exactly at epoch 1), without returning
  superseded recipient envelopes or filtering historical epochs by requester
  membership era. Consequently, current document access includes retained
  history. `GET /containers/:containerId/kek-log` serves the append-only
  rotation log paged at `256` epochs per page (`CONTAINER_KEK_LOG_PAGE_LIMIT`;
  see [limits-hard.md](../limits-hard.md#container-keying)) — returning each
  epoch's write-once bridge, retained cross-epoch wraps, and at most one
  historical keyring per request — as the rebuild/repair path for any current
  reader.

## Writer Projections And Known Citations

Container and document writer projections deduplicate manifest bundles and
allow clients to omit already-verified bytes via `knownCitations` hints
(greenfield wire shape `#2903`, no pre-deduplication compatibility path):

![Writer projection deduplication and knownCitations omission: client sends verified-cache digests (max 512 manifests, 512 KEK levels, 64 directories) from the same organization; API serves uncached bundles once with reduced state, stubs matched KEK levels, and nulls matched directory payloads; client refills strictly from cited bytes and falls back to one unhinted refetch on any mismatch.](../diagrams/projection-known-citations.svg)

### Deduplicated Bundles And Reduced State (`TLP-03-R07`)

Every access-manifest bundle travels at most once in a `bundles` map keyed by
`manifestHash`. Every manifest position (`path`, each KEK's
`containerManifestHistory`, and for documents: authorizing paths,
`linkedContainerPublicPaths`, `documentManifest`, `documentManifestHistory`,
`documentContainerManifestHistory`, and `documentManifestContainerPaths` rows)
cites that map by hash.

| Reduced-State Category | Fields ([`servedManifestBundle.ts`](../../packages/validators/src/util/servedManifestBundle.ts)) | Client Reconstruction Rule |
| --- | --- | --- |
| **Omitted from served `state`** (exact set; container & document bundles only — blob bundles keep full state) | From `manifest`: `version`, `organizationId`, `epoch`, `previousManifestHash`, `eventHash`, plus `containerId` (for containers) or `documentId` (for documents) copied from `manifest.objectId`. From `event.body` (container bundles only, when plain object): `containerKeyEpochId` and `containerKeyPublicKey`. | Client **MUST** resolve every citation to its own bundle copy before any cache or verifier inspects the projection, refilling omitted fields solely from that bundle's signed manifest and body (a served copy **MUST NOT** override signed fields). |
| **Retained in served `state`** | Container parent pin, metadata document, `systemSlot`, direct grants, `referencedPrincipalHeads`, `referencedUserDeviceHeads`; document linked containers | Verifier **MUST** derive state from the recursively verified predecessor, require equality with completed state, recompute every cited `manifestHash`, resolve parent paths from signed bodies' parent pins rather than served state, and select cited ancestors by manifest `objectId`. |
| **Response-shape failures** | Cited hash missing from `bundles`/`omittedBundles`, key mismatch (`key !== bundle.manifestHash`), or uncited bundle | **MUST** fail closed as a response-shape failure. *(Document purge proofs still carry full stored state so a purge may verify a hash-only snapshot.)* |

### Verified-Cache Hints (`knownCitations`) (`TLP-03-R08`)

`POST /containers/writer-projections/query` and
`POST /documents/writer-projections/query` **MAY** include `knownCitations`
containing unique digests from bytes the device durably verified within the
**same organization** (never across organizations). The client cites in order:
first the latest verified KEK level of each container on the target's lineage
(following stored container parents, or a listed parent's lineage for an
unstored prefetched folder when listing organization agrees), then those
objects' bundles, then the organization's most recently verified bundles:

| Hint Field | Digest & Cap | Server Omission Shape | Client Refill & Fallback |
| --- | --- | --- | --- |
| `knownCitations.manifests` | Manifest hashes; max `512` ([`MAX_WRITER_PROJECTION_KNOWN_MANIFEST_HINTS`](../../packages/validators/src/request/writerProjectionQuery.ts)) | Lists omitted cited hashes in required `omittedBundles` (never in both `bundles` and `omittedBundles`; every omitted hash **MUST** be cited) | Refill strictly from request's own cited bytes; else refetch once with no hints |
| `knownCitations.kekLevels` | Domain-separated SHA-256 (`tearleads.keying.container-kek-level-citation`) of canonical level wire JSON; max `512` | Returns stub `{levelDigest, containerManifestHistory}` so manifest citations still count; any change yields a new digest and travels in full | Replace stub only from cited held level whose manifest citations equal the stub's; else refetch once with no hints |
| `knownCitations.directories` | Organization state hashes whose payloads match signed `payloadCiphertextHash`; max `64` ([`MAX_WRITER_PROJECTION_KNOWN_DIRECTORY_HINTS`](../../packages/validators/src/request/writerProjectionQuery.ts)) | Sets `policyEvidenceByOrganization[orgId].organizationPayloads[].payload` to `null` ([directory payload citations](../principals/projection-policy-evidence.md#directory-payload-citations)) | Refill each `null` from cited payload before ordinary verification; uncited `null` triggers one unhinted refetch |

Hints **MUST NOT** grant any authorization: the API authorizes and verifies
stored evidence identically, and clients verify the rebuilt projection
identically to an unhinted response.

## Principal Rematerialization And Inline Rekeys

- **`TLP-03-R09` (Atomic group-grant rematerialization):** Principal rotations
  and membership mutations **MUST** rematerialize every retained group
  container grant in the same transaction as the new principal state (naming
  the new principal head and wrapping the current container KEK to it).
  Completeness is authenticated by the principal state's `grantRoot` (canonical
  sorted `{containerId, accessLevel}` digest) and `grantCount`: clients plan
  from verified current/next projections, the API recomputes the required union
  from stored verified manifests, and the policy plus exact container batch
  commit or roll back together (standalone group-grant changes are accepted
  only when already matching the signed projection). A fresh client therefore
  needs only the current verified principal policy and current container grant
  to recover still-authorized containers, never historical principal keys (even
  though `/policy/member-envelopes` serves live principals' historical sets for
  `memberEnvelopesRoot` verification, and deleted groups erase their envelopes).
  Removed users cannot read replacement wraps; re-added users receive the
  current principal key and recover through current rematerialization.
- **`TLP-03-R10` (Inline `containerRekeys[]`):** Document and blob writes
  **MAY** carry signed `container.rekey` requests inline in
  `containerRekeys[]`. The API **MUST** apply them in the same transaction
  before resolving document/blob targets and roll them back if the enclosing
  write fails. On document sync, a stale inline rekey returns
  `409 document_sync_state_stale` and **MAY** include readable current
  `principalHeads[]` for stale principal policies, which clients recover via
  ordinary policy reads before refetching the writer projection and replanning.
- **`TLP-03-R11` (Coded permanent absence):** An absent target on
  `POST /containers/:containerId/delete`, a document-listing lane, or
  writer-projection reads returns `404 container_not_found` (a lane `failure`).
  Clients **MAY** treat that exact status-and-code pair as permanent absence
  (installing a maximal anti-resurrection fence on delete, marking the listing
  lane unavailable, or purging dormant metadata during restoration sweeps). Any
  bare, malformed, unknown, or wrong-status tag is not deletion authority and
  **MUST** fail closed.

## Acknowledgements And Conflict Codes

### Hash-Only Acknowledgements (`TLP-03-R12`)

Mutations acknowledge by hash and **MUST NOT** echo the signed event, body,
manifest, state, key epoch, wraps, keyring, recipient targets, or KEK history.
Clients **MUST** compare every returned hash against the plan they signed,
refuse any mismatch, record state built from their plan, and cache authored
bundles in their
[verified-bundle cache](../principals/projection-policy-evidence.md#cost-and-retained-history-tradeoff)
when `bundleDigest` matches (a differing digest simply skips local caching so
the next projection carries the bundle):

| Mutation Family | Returned Acknowledgement Fields |
| --- | --- |
| **Container mutations** (create, share, revoke, rekey, move, recite, with-metadata-document, carried `containerRekeys`, policy `containerMutations`) | Signed identity (`containerId`, `organizationId`, `parentId`, `systemSlot`), `createdAt`, `updatedAt`, `eventHash`, `manifestHead`, `bundleDigest` (`tearleads.keying.access-manifest-bundle-citation` over canonical `event`, `manifest`, `manifestHash`, served `state`), and (except recite) `containerKek` (`containerKeyEpochId`, `containerKeyEpoch`, `keyEpochHash`, `keyTargetHash`, `keyringHash` — `null` at epoch 1 — `parentContainerKeyEpochId`) |
| **Document creates & link-set mutations** (including metadata & provisioning documents) | `id`, `eventHash`, `manifestHash`, `contentKeyEpoch`, resolved KEK `targetHash`, `bundleDigest`, plus `createdAt` and `initialSync` on create (organization provisioning adds `rootBundleDigest`) |
| **Document sync & attachment binds** | Sync omits active content-key bundle and KEK targets (client persists its planned bundle/targets); attachment bind returns binding identity, `eventHash`, `contentKeyEpoch`, `writeHeaderHash`, `blobKeyTargetHash`, and `blobAccessManifestHash` |

### Container Mutation Conflict Codes (`TLP-03-R13`)

Clients **MUST** replan or adopt solely on exact status plus code (from
[`containerMutationError.ts`](../../packages/validators/src/response/containers/containerMutationError.ts);
compound creates also admit document-domain codes; missing, malformed, or
unknown tags are terminal; conflict bodies **MUST NOT** carry database
statement text):

| Status & Code | Meaning | Normative Client Action |
| --- | --- | --- |
| `409 container_mutation_state_stale` | Stale parent, predecessor, or concurrent mutation | Refetch writer projection and replan |
| `409 principal_policy_stale` | Cited `principalPolicyRefs` behind current head | Recover current readable heads via policy reads, refetch projection, and replan |
| `409 container_ancestor_rekeys_required` | First direct grant sits below a chain pinned to a retired epoch | Re-key the stale ancestor chain first (`requiredContainerIds`), then retry |
| `409 container_descendant_rekeys_required` | Rotation omitted owed carried descendant rekeys | Sign and carry the rekeys named in `requiredContainerIds` parent-first, then retry |
| `409 container_descendant_rekeys_inaccessible` | Self-revoker lacks write access on owed carried levels | Terminal; another authorized member must complete the revoke |
| `409 container_carried_rekey_limit_reached` | Share, move, or multi-link would exceed 1,024 carry nodes | Terminal structural refusal |
| `409 container_path_too_deep` | Create or move exceeds `MAX_CONTAINER_PATH_LENGTH` (`100`) | Terminal for that path; abandon queued move or keep create intent until re-parented |
| `409 container_manifest_already_exists` | Stable-id create retry hit committed container | Proves container committed; **MAY** adopt after verifying epoch-1 birth lineage (`containerManifestHistory` signer, organization, and `systemSlot`), reconciling peer moves/rekeys or queueing an owed move from the verified head parent, deferring on `container_cycle`, crawling parent lanes on `404 container_not_found` until a `deleted` tombstone settles an unedited birth seed or retains dormant offline edits, and terminally parking proven `foreign_container_create` collisions ([`ContainerCreateAdoption.tla`](../../formal/tla/local-trust/ContainerCreateAdoption.md), [`ContainerAdoption.lean`](../../formal/lean/Tearleads/Sync/ContainerAdoption.lean)) |
| `409 document_manifest_already_exists` | Compound create conflicted on document manifest | **MUST** treat as terminal unless client independently verifies both remote artifacts (conflict can roll back newly created container) |
| `409` with `systemSlotTaken: true` (uncoded) | Organization already holds requested `systemSlot` | Hold (`slot_taken`) and request a parent listing; **MUST NOT** retry create while held (fold local copy into verified listed twin; retry only if a completed parent listing shows no synced twin) |
| `409 container_unavailable` | Cited path element's `containers` row was deleted (distinct from `404 container_not_found`, `TLP-03-R11`) | Terminal refusal on mutation |
| `404` / `409 carried_rekey_stage_not_found` | Carried-rekey stage does not exist or belongs to another user (`404` on stage routes; `409` on committing rotation or group policy commit so a swept stage never impersonates a deleted container or group) | Open a fresh stage and re-upload carried rekeys |
| `409 carried_rekey_stage_expired` | Carried-rekey stage passed its `15 min` TTL (`expiresAt`) | Open a fresh stage and re-upload carried rekeys |
| `409 carried_rekey_stage_limit_reached` | Caller reached per-user (`4`) or organization (`8`) active carried-rekey stage limit | Abandon stale stages or wait for active ones to complete/expire |
| `409 carried_rekey_stage_target_mismatch` | Stage `targetKind`, `organizationId`, `targetContainerId`, or `targetPrincipalId` does not match the committing mutation | Open a stage bound to the exact committing target |
| `409 carried_rekey_stage_incomplete` | Stage is missing expected entries (`missingContainerIds`, parent-first) | Upload missing chunks, then retry promotion |
| `409 carried_rekey_stage_stale` | Staged entries were invalidated by concurrent manifest, policy, device-epoch, or staged-parent changes (`staleContainerIds`, parent-first) | Re-sign and re-upload `staleContainerIds` parent-first, then retry promotion |

### Root-Membership Access Propagation And `idsOnly` Discovery (`TLP-03-R15`)

Principal-policy membership or grant changes alter effective access on
descendant containers and linked documents without republishing descendant
container rows or document rows. To propagate those access changes on warm
catch-up without full-tree re-listing, the Rust sync engine
([`packages/core`](../../packages/core/), `#3898`) implements the following
rule:

- **`TLP-03-R15` (Paired unwatermarked root-membership sweep & local access
  derivation — Rust engine):**
  1. `POST /containers/parent-lanes/query` accepts an unwatermarked root lane
     with `idsOnly: true` (`parentId: null`, `watermark: null`), returning
     compact `idsPage` entries carrying `{id, organizationId, parentId,
     effectiveAccessLevel, systemSlot}` without advancing any watermark or
     replaying tombstones. Warm catch-up **SHOULD** pair this lane alongside
     the watermarked `"root"` delta lane inside the same batch request.
  2. When an `idsPage` entry for a non-paused organization names a container
     that is unheld locally, lacks server metadata/creation timestamps, or
     structurally mismatches local state (organization, `systemSlot`, or
     server-accepted parent), the client **MUST** fall back to one
     unwatermarked full-summary root listing (`idsOnly: false`, without
     persisting a watermark or replaying historical tombstones) to hydrate or
     refresh it. Pure `effectiveAccessLevel` changes on already-held synced
     containers **MUST NOT** trigger a full fallback, and an unheld container
     carrying either an uncleared `Deleted` tombstone or an uncleared
     `AccessRevoked` fence already attempted at its current generation **MAY**
     suppress repeated fallbacks until the tombstone clears or the fence
     generation advances.
  3. Clients **MUST** reconcile local access only after the unwatermarked sweep
     drains completely (`hasMore: false` across all pages without error): an
     incomplete or failed sweep **MUST NOT** demote unseen roots or overwrite
     effective access from partial observations.
  4. Upon sweep completion, the client **MUST** derive each non-paused synced
     container's `effective_access_level` and `root_lane_member` in one
     savepoint via the additive path-access law
     (`effective(C) = max(directGrant(C), effective(serverParent(C)))`, proved
     in [`PathAccess.lean`](../../formal/lean/Tearleads/Access/PathAccess.lean))
     and recompute ordinary synced documents' `effective_access_level` as the
     maximum across their server-accepted linked containers. While a local
     `container.move` or `document.placement` intent is unsynced, derivation
     **MUST** anchor to the server-accepted `source_container_id` (updated
     atomically if remote discovery observes a server-side reparent) and
     server-accepted link baseline (`document_intent_link_targets` `unlink` /
     `keep`), never to optimistic targets (`link`) or to ones taken back
     (`undo`); settling a placement
     intent atomically clears the intent and recomputes document access.
  5. Paused organizations **MUST** defer access updates until organization sync
     resumes, at which point the client **MUST** request a fresh root crawl.
     Any committed access change **MUST** evict cached writer-projection
     `knownCitations` (`TLP-03-R08`,
     [`RootAccessPropagation.tla`](../../formal/tla/document-sync/sharing/RootAccessPropagation.tla)).
     `Roster Profiles` is an independent organization root with built-in
     `Admins: admin` and `Members: read` grants (mirroring `Organization
     Metadata`), so ordinary members discover and read roster profile documents
     directly without admin promotion plumbing.

## Document Link And Sync Protocol

The normative link-set, write-verification, DEK-rotation, pagination,
checkpoint, and conflict rules live in
[TLP-04: Document Link-Set & E2EE Sync Protocol](./tlp-04-document-sync.md)
(with extended client sync scheduling notes in
[document-link-and-sync-protocol.md](../sync/document-link-and-sync-protocol.md)).

## Security Considerations And Conformance

- **Trust boundary:** Database rows, projection caches, and `knownCitations`
  hints are non-authoritative performance layers; both server and client
  re-verify signed lineage and commitments end to end.
- **Formal models & proofs:** Covered by
  [`NoBrickedDevice.tla`](../../formal/tla/container-keying/NoBrickedDevice.tla),
  [`InaccessibleIntermediateRepair.tla`](../../formal/tla/container-keying/InaccessibleIntermediateRepair.tla),
  [`StagedCarriedRekeys.tla`](../../formal/tla/container-keying/StagedCarriedRekeys.tla),
  [`KeyringReachability.tla`](../../formal/tla/container-keying/KeyringReachability.tla),
  [`ManifestHistory.tla`](../../formal/tla/container-keying/ManifestHistory.tla),
  [`RootAccessPropagation.tla`](../../formal/tla/document-sync/sharing/RootAccessPropagation.tla),
  [`ContainerCreateAdoption.tla`](../../formal/tla/local-trust/ContainerCreateAdoption.tla),
  [`SystemSlotFold.tla`](../../formal/tla/local-trust/SystemSlotFold.tla),
  [`SystemSlotVersions.tla`](../../formal/tla/local-trust/SystemSlotVersions.tla),
  and Lean 4 proofs — Gate F4
  ([`PathAccess.lean`](../../formal/lean/Tearleads/Access/PathAccess.lean),
  [`PathIntegrity.lean`](../../formal/lean/Tearleads/Access/PathIntegrity.lean),
  [`CheckpointLineage.lean`](../../formal/lean/Tearleads/Access/CheckpointLineage.lean),
  [`LineageFloor.lean`](../../formal/lean/Tearleads/Access/LineageFloor.lean),
  [`LineageFloorWalkProofs.lean`](../../formal/lean/Tearleads/Access/LineageFloorWalkProofs.lean),
  [`LineageFloorProofs.lean`](../../formal/lean/Tearleads/Access/LineageFloorProofs.lean),
  [`formal/lean/vectors/access.json`](../../formal/lean/vectors/access.json))
  and the sync-adoption and system-slot-fold modules
  ([`ContainerAdoption.lean`](../../formal/lean/Tearleads/Sync/ContainerAdoption.lean),
  [`SystemSlotFold.lean`](../../formal/lean/Tearleads/Sync/SystemSlotFold.lean),
  [`formal/lean/vectors/sync_adoption.json`](../../formal/lean/vectors/sync_adoption.json)).
