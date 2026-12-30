# Client SDK: Configuration And Services

Part of [client SDK configuration](../configuration.md).

## Advanced Configuration

The [SQLite setup guide](../sqlite-setup.md) shows explicit durable storage,
keyring-derived keys, custom API routing, and encrypted blob adapters.
Initialize the worker before passing its runtime to the SDK.

Client capabilities:

| Namespace | Owns |
| --- | --- |
| `tearleads.database` | SQLite client and `ExecSql` executor |
| `tearleads.identity` | signing and encapsulation key pairs, seed phrase state |
| `tearleads.blobs` | local blob byte storage |
| `tearleads.session` | registration, auth token, personal-org identity, and active context |
| `tearleads.devices` | device-chain listing, renaming, revocation, seedless public-key pairing (`startPairing`/`inspectPairing`/`approvePairing`/`pollPairing`/`finishPairing`/`cancelPairing`), and explicit cold recovery (`recoverWithSeedPhrase`; see [user device pairing](../../user-device-pairing.md)) |
| `tearleads.twoFactor` | TOTP two-factor contract (`TwoFactor`, `TwoFactorStatus`, `TwoFactorSetup`, `TwoFactorAnswer`, `TwoFactorRequestError`); in rust-engine mode its shell methods are retired — use [`engineTwoFactorWorkflow.ts`](../../../../packages/client-sdk/src/engine-workflows/auth/engineTwoFactorWorkflow.ts) from `@tearleads/client-sdk/engine-workflows` (`getEngineTwoFactorStatus`, `beginEngineTwoFactorSetup`, `enableEngineTwoFactor`, `disableEngineTwoFactor`, `regenerateEngineTwoFactorRecoveryCodes`; see [local keyring](../local-keyring.md)) |
| `tearleads.network` | online/offline state passed into sync workflows |
| `tearleads.apiVersion` | latest `X-Tearleads-Api-Version` response header, for diagnostics |
| `tearleads.subscribeApiNetworkFailures` | every API request that got no response (plain cancellations excluded), with its secret-free [`ApiNetworkFailureDetails`](../../../../packages/api-client/src/networkFailure.ts), for diagnostics (see [API network failures](../../api/api-network-failures.md#reporting-to-sentry)) |
| `tearleads.apiRequests` | per-identity HTTP attempt counts and timings (see [API Request Counts](../runtime-behavior.md#api-request-counts)) |
| `tearleads.events` | remote event list passed into sync workflows |
| `tearleads.runtime` | workflow runtime input snapshots for host stores and providers |
| `tearleads.syncBillingGate` | organizations whose sync writes the API refused with HTTP 402, for billing prompts. Sync runs in the engine, so the host passes on what `EngineClient.onPaymentRequired` reports with `notifyPaymentRequired` |
| `tearleads.documents` | document editing, lists, deletion, subscriptions, and runtime composition |
| `tearleads.containerContents` | container tree, document queries/links, discovery, diagnostics, and runtime composition |
| `tearleads.deviceFirst` | shared locally durable container mutation store, instant container/document projection, and background reconciler |
| `tearleads.organizations` | strict local-first organization and durable data-usage projections, exact-head history from verified policy storage, server-authoritative billing eligibility, and the user's own memberships with per-organization sync pauses (`memberships`; see [organization memberships](../../../principals/organization-memberships.md)) |
| `tearleads.root` | platform-operator identity and organization lookups (paged directories and rosters, sessions, billing with the latest 50 billing events, data usage), pending blob deletions, the ops-health report, scheduled job schedules and run history with captured output, RevenueCat webhook deliveries, the root audit trail, and identity suspension, offered only when the session is root |
| `tearleads.userIdentities` | signed-in user identity link (`createLink`; in rust-engine mode `verifyLink` is retired and `resolveVerified` / `createLinkFor` return `null` for peers — use [`verifyEngineIdentityLink`](../../../../packages/client-sdk/src/engine-workflows/auth/engineIdentityLinks.ts), `resolveEngineVerifiedIdentity`, and `createEngineIdentityLinkForUser` from `@tearleads/client-sdk/engine-workflows` for peer links and independent anchors) |
| `tearleads.securityIncidents` | durable local records of terminal trust-boundary verification failures |

Prefer instance services so document and container stores share the active
database, identity, sync, and subscription scope. Product code should use the
namespaces above; import internals only for
[SDK development](../client-sdk-seams.md) or
[custom persistence](../custom-document-persistence.md).

`tearleads.network` defaults to automatic mode: browser events and API request
results set `online`. Hosts can force diagnostics with `setMode("offline")` or
`setMode("online")`, then resume detection with `setMode("automatic")`.

In the mode `offline`, a sign-in, a registration and the start of a pairing fail
at once, as they do without a network, and send nothing. (A host that calls
`startEngineDevicePairing` without an account checks for a network itself.) A read
that has to start sync itself starts it offline
([`engineAuthSessionHelpers.ts`](../../../../packages/client-sdk/src/engine-workflows/auth/engineAuthSessionHelpers.ts)),
so sync asks for nothing on its own. The mode does not hold back that read, or
anything else that the user asks for: a host checks `online` before it offers it.

### Organizations and groups

[Organization](../../../glossary/principals.md#organization) and custom group names
are encrypted. Every organization requires an independent metadata root with
[Admins](../../../glossary/principals.md#organization-admins-group)/admin and
[Members](../../../glossary/principals.md#organization-members-group)/read
[grants](../../../glossary/access.md#grant), isolated from personal-root shares
and
rotations. The SDK verifies signed directories and decrypts group names for all
members. Built-in labels follow signed roles; operator organization listings
expose IDs, never names. Organization profile documents are optional.

A host that shows an organization's groups asks for them with
`showEngineDirectoryAndGroups`
([`engineGroupNames.ts`](../../../../packages/client-sdk/src/engine-workflows/org/engineGroupNames.ts)).
Sync then reads the names that the device lacks in the background, stores them,
and reports the `org-manager` slice as changed for each batch
([`sync_group_names.rs`](../../../../packages/core/crates/tearleads-runtime/src/sync/sync_group_names.rs)).
Until then a custom group has an empty `name`. `nameUnreadable` marks one that
nobody can read.

Group membership add/remove inputs require `expectedGroupName`, captured from
the label the user selected. The engine verifies the signed policy name before
recipient resolution or key use
([`commands_remote_org_group_access.rs`](../../../../packages/core/crates/tearleads-runtime/src/org/groups/commands_remote_org_group_access.rs),
[`group_metadata.rs`](../../../../packages/core/crates/tearleads-engine/src/admin/group_metadata.rs)).
A mismatch fails closed and is reported as a
[security incident](../../../security-guarantees/identity-and-policy.md#local-security-incident-detection).

Low-level group creation requires `metadataAccess`. The initial policy builder
requires `metadataKey` for a custom group or `builtinRole` for a reserved group.
Membership and share helpers use `readEncryptedName` to bind the selected label
to verified metadata. The normal client facade supplies these dependencies.

### Root operator lookups

Root exposes `loadOrganizationDataUsage(organizationId)` for the synced document
and blob breakdown, and `listDataUsageReport({ search, cursor, limit })` for
paginated usage by organization. Both enforce the same session lifecycle gate
as other Root lookups. Report rows include zero-usage organizations; each page
is read on demand and does not represent a frozen platform-wide snapshot.

Root also exposes `listAuditEvents({ subjectId, cursor, limit })`: every
recorded root lookup and root access change, newest first, optionally only
those an identity or organization acted in or was the target of. The server
records each Root request, including this listing, before answering it; an
event with a null actor came from the API CLI.

### Documents and attachments

[Document](../../../glossary/content.md#document) stores initialize
automatically before
mutating operations such as `setText(...)`, `setStructuredFields(...)`,
`attachFiles(...)`, `replaceAttachment(...)`, and `relink(...)`. Use
`ensureInitialized()` only for an explicit readiness probe before reading a
ready snapshot. Use `tearleads.runtime.input(containerId)` for host runtime
input; SDK facades retain API access and incident reporting. Orphan-recovery
queries accept a null container plus the active organization; use the indexed
`hasOrphanedDocuments(...)` probe.

Attachment methods persist required `contentSha256` digests in encrypted
document content and pending-upload rows. `attachFiles(...)` and
`replaceAttachment(...)` store the file first and the edit that names it second.
If a shared file is deleted in between, they store it again and repeat the edit
once; when that fails too they reject, and the host must tell the user. Recovery
restores
[slots](../../../glossary/content.md#attachment-slot) without reading bytes. Hydration
replaces a held copy only with bytes matching the document intent; a valid
served [binding](../../../glossary/content.md#attachment-binding) the document has
not recorded fills only an empty slot, or a held copy found missing or damaged
whose row already differed from the document intent. Removal queues local
bytes for reference-aware reclamation, including copies shared by pending
uploads after reset. Document persistence repositories
([`documents.rs`](../../../../packages/core/crates/tearleads-client/src/repos/documents.rs),
[`document_runtime.rs`](../../../../packages/core/crates/tearleads-client/src/repos/document_runtime.rs))
provide the orphan-blob queue and reference checks described in
[custom persistence](../custom-document-persistence.md).

A host that attaches a file right after creating its document can open it with
`documentLinks().openDocument({ ..., deferInitialUpdate: true })`. The birth
commits without its own pending update and scheduled sync waits, so the first
`attachFiles` delta carries it and the import costs one
[Loro update](../../../glossary/content.md#loro-update); if that attach does not
land, the store enqueues the birth on its own. A caller that gives up before
attaching must call `attachFiles([])` to release the wait. If nobody does, for
example because the app closed, the engine releases it two minutes after the
first edit
([`held_births.rs`](../../../../packages/core/crates/tearleads-engine/src/editing/held_births.rs)):
the document is sent with everything written since, and a file attached later
follows in an update of its own. The engine document
store
([`engineDocumentStore.ts`](../../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentStore.ts))
takes the option, with `remoteSyncMode`, in a trailing
[`DocumentStoreOpenOptions`](../../../../packages/client-sdk/src/stores/documents/types.ts)
object.

`initialStructuredFields` and `initialRows`, on the same options and on the
`tearleads.documents.open(...)` and `documentLinks().openDocument(...)` inputs,
put content known at creation into the birth update beside the kind and text,
so the first sync can send it inside the create. An existing record ignores
them; fields need a non-note kind.

A host that opens a listed document only to read it passes
`createIfMissing: false` in the `documents.open(...)` options.
When the record is gone, as when a listing row is stale, the store stays
unloaded and `ensureInitialized()` resolves `false`, instead of creating an
empty record. A later open that may create joins the same store and creates
the record from its own kind, text and initial content.

The `.env` file kind is SDK-owned so every host writes the same shape:
`ENV_FILE_DOCUMENT_KIND`, the
[`ENV_FILE_NAME_FIELD`](../../../../packages/client-sdk/src/data/documents/envFile.ts)
structured field, one row
per variable keyed by `ENV_FILE_VARIABLE_KEY_FIELD` and
`ENV_FILE_VARIABLE_VALUE_FIELD`, and `parseEnvFileText` with
`isValidEnvFileVariableName` for importing `.env` text.

For bounded UI hydration, resolve `localId` with
`tearleads.documents.findLocalIdByDocumentId(documentId)`, open with
`remoteSyncMode: "on-demand"`, and await `requestRemoteSyncAndWait(signal)`.
It returns `false` unless a pass completes. Abort on unmount; cancellation
releases only waiter-owned work. See the
[on-demand lifecycle](../custom-document-persistence.md#on-demand-document-lifecycle).

### Blob attachment service

A host with streaming HTTP responses can set `streamingDownloads: true` in
[`TearleadsOptions`](../../../../packages/client-sdk/src/TearleadsOptions.ts).
For a known dataset, call
`runtime.blobAttachments.withExpectedDownloads(documentId, sizesBySlot)` to
limit each slot's transfer before decryption.
The optional third argument is an abort signal. The fourth receives each
verified binding after decryption so a fixture reader can compare it with a later
listing. A host with a
[buffering HTTP bridge](../../../limits-soft.md#mobile-and-desktop-shells) keeps
the default for ordinary downloads. Custom adapters must explicitly declare `supportsBoundedAttachmentReads`
and enforce the metadata and ciphertext limits before buffering.

Attachment upload, hydration, and detach run inside the Rust engine
([`upload.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload.rs),
[`hydrate.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/hydrate.rs),
[`detach.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/detach.rs),
and
[`step_attach_upload.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_upload.rs)),
driven by `SyncEngine` over the host's HTTP, SQLite, and blob-store ports.

Before each bind, the uploader reads the verified document version and sends it
with the bind request, which the API checks under the document head lock: a bind
is refused with `409 attachment_document_changed` while the document holds
another device's committed update that version lacks. After such a refusal the
uploader pulls, re-checks the slot, and retries the same signed bind on the kept
stage up to three times; if the slot no longer asks for the bytes, the bind is
abandoned while keeping the stage for later reconciliation. With each version,
the engine also sends the document's processed cursor when that version covers
the frontier recorded with it, so an update this device voided does not refuse
the bind. See the
[document version precondition](../../../protocol-specification/tlp-05-blobs.md#document-version-precondition).

Attachment detach likewise carries `documentVersionVector` (holding none of the
caller's unsent ops) and the processed cursor. The API refuses the detach with
`409 attachment_document_changed` while the document holds a committed update
that version lacks, or while the binding was bound at a version holding an op no
committed update declares; the engine pulls, confirms the slot is still removed,
and detaches at the newer version. Every served page, binding, and ciphertext is
verified before decryption or local writes.

### Container mutation service

Signed container mutations (`create`, `share`, `move`, `rekey`, `revoke`,
`recite`, and `delete`) run inside `tearleads-engine`
([`mutations/workflows.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows.rs),
[`workflows_create.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_create.rs),
[`workflows_move_recite.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_move_recite.rs)),
invoked from `@tearleads/client-sdk` through
[`engineContainerRemoteWorkflow.ts`](../../../../packages/client-sdk/src/engine-workflows/org/engineContainerRemoteWorkflow.ts)
and
[`engineOrgGrantRevocation.ts`](../../../../packages/client-sdk/src/engine-workflows/org/engineOrgGrantRevocation.ts).
To share a folder with a user, or to take their access away, the app names only
the folder, the user and the access level. The engine reads the folder as it is
now, and for a share the user's devices, signs, and starts over at most three
times if somebody else changed the folder in the meantime. If the user has this
access already, or none by name any more, nothing is sent and `revokeGrant`
resolves to `null`
([`current_folder.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/current_folder.rs)).
The same goes for taking a folder away from a group. That changes the group's
signed policy and gives the group a new key, so the engine first reads the
organization's policies and whoever in the group it does not know
([`commands_remote_org_group_basis.rs`](../../../../packages/core/crates/tearleads-runtime/src/org/groups/commands_remote_org_group_basis.rs)).
For many groups or people it does so in several runs, and the SDK asks again
until it is done.
The engine signs with the keys of live sync. If that has not started yet, the SDK
gives them to the engine first
([`engineLiveSyncCredentials.ts`](../../../../packages/client-sdk/src/engine-workflows/engineLiveSyncCredentials.ts)).
Container creation atomically creates the container and its encrypted metadata
document via `POST /containers/with-metadata-document` and pins both manifest
checkpoints, so callers never create the metadata document a second time.

### Remote document service

Remote document creation, sync pull/push, and purge run inside `tearleads-engine`
([`executor_doc.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc.rs),
[`step_doc.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc.rs),
[`step_doc_pull.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_pull.rs),
[`step_doc_push.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_push.rs)),
respecting organization billing blocks, per-operation lifetimes, and verified
writer projections.

### Sync and container recitation

Document sync loops paginated pulls
([`step_doc_pull.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_pull.rs))
and validates every served update sequentially on a scratch document
([`document_pull_judge.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs),
[`verdicts.rs`](../../../../packages/core/crates/tearleads-client/src/repos/verdicts.rs)).
The pass skips each
[void update](../../../glossary/content.md#void-update), records it in
`document_void_updates`, and pulls deferred updates again. Inline ancestor
repairs plan container rekeys through
[`plan_rekey.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/plan_rekey.rs)
and
[`ancestor_repair.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/ancestor_repair.rs);
sync derives successor targets and coded retries. Verification failures preserve
[`KeyingVerificationError`](../../../../packages/crypto/src/keying/core/verificationError.ts);
missing historical content-key epochs during
[history verification](../document-history.md#verifying-history) surface
[`DocumentRawHistoryUnavailableError`](../../../../packages/client-sdk/src/workflows/documents/syncPlan/documentRawHistoryError.ts).

When the API refuses a push with `document_sync_peer_owned` or
`document_sync_dependency_uncommitted` and names `peerFrontiers`,
[`peer_rebase.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/peer_rebase.rs)
plans recovery
([peer ownership](../../../sync/peer-ownership.md#rebasing-onto-a-fresh-peer))
— rebasing unsent operations onto a fresh peer, relaying missing operations when
a frontier regressed below committed history, abandoning quietly when the queue
already covers every regressed frontier, or recording a terminal failure when
nothing can be cut without duplicating committed operations.

Sync lanes in `tearleads-engine` follow the phase order in
[client sync ordering](../../../sync/client-sync-ordering.md)
(`Structural < Document < Blob`), with fair rotation among ready lanes in a
phase. Structural work remains a phase barrier; priority never interrupts a
running lane step.

Container mutations, ancestor KEK repairs, and atomic group-policy
rematerializations run bounded best-effort
[re-cites](../../../security-guarantees/access-and-content.md#held-descendant-re-citation)
for locally pinned verified descendants
([`workflows_recite_pinned.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_recite_pinned.rs)),
retaining up to 256
[heads](../../../glossary/sync.md#head) and sending at most eight re-cites per
pass within the workflow's remaining HTTP step budget. Failures are isolated so
committed mutations still stand; no subtree fetch or retry occurs, and keys and
grants stay unchanged. It is not a descendant-rekey or freshness guarantee.
Re-citation stops at
[container epoch 512](../../../limits-hard.md#container-keying) to reserve the
remaining verifier history budget for ordinary mutations. Organization grant
revocation binds its execution and group rematerialization cascades to the
captured session, organization, signing identity, and database lifetime.

Container listing cursors mirror the API's feeds: one `root` cursor lists all
accessible organizations; `parent:<containerId>` and document lanes use the
globally unique container ID, never the viewer's selected organization. Purging
an organization clears that global root cursor and only its own child/document
lanes.
