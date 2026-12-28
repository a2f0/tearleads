# API Architecture

## Summary

This document defines two related but distinct axes:

- protocol planes describe *what kind of state* we are handling
- API layers describe *where code lives* and *what each part is allowed to do*

For shared protocol terminology, see [glossary.md](./glossary.md).

## Protocol Planes

The protocol has three main planes:

1. [document plane](./glossary/content.md#document-plane)
2. [attachment plane](./glossary/content.md#attachment-plane)
3. [access plane](./glossary/access.md#access-plane)

These are described in [loro-e2ee-sync-protocol.md](./sync/loro-e2ee-sync-protocol.md).
The cross-package handshake and proof contract is specified in
[protocol-specification.md](./protocol-specification.md).

A single use case can touch more than one plane. For example:

- `shareContainer` is mostly access-plane work
- `createContainer` touches [access plane](./access-plane.md) and
  metadata-document setup
- signed document/blob mutations span document, attachment, and access
 planes

Protocol planes are a domain model, not a source-tree layout rule.

## HTTP Protocol Surface

The executable route and validator shapes are defined by the operation contracts
in [`packages/validators/src/operation`](../packages/validators/src/operation/)
and their registrations under
[`packages/api/src/routes`](../packages/api/src/routes/);
[`generated/openapi.json`](../generated/openapi.json) is generated from them
and lists every route; each operation and named schema carries a
plain-language description. Those sources are the source of truth.

Write surfaces:

| Capability | Route | Validator |
| --- | --- | --- |
| Request auth challenge | `POST /auth/challenge` | [`ChallengeRequest`](../packages/validators/src/request/auth/challenge.ts) |
| Verify auth challenge | `POST /auth/verify` | [`VerifyRequest`](../packages/validators/src/request/auth/verify.ts) |
| Register identity and bootstrap root state | `POST /auth/register` | [`RegistrationRequest`](../packages/validators/src/request/registration.ts) |
| Destroy current session | `POST /auth/logout` | n/a |
| Destroy a user session | `DELETE /auth/sessions/:sessionId` | n/a |
| Mint a one-time websocket ticket | `POST /auth/ws-ticket` | n/a |
| Start two-factor setup | `POST /auth/two-factor/setup` | n/a |
| Turn two-factor on with an authenticator code | `POST /auth/two-factor/enable` | [`TwoFactorEnableRequest`](../packages/validators/src/request/auth/twoFactor.ts) |
| Turn two-factor off | `POST /auth/two-factor/disable` | [`TwoFactorConfirmationRequest`](../packages/validators/src/request/auth/twoFactor.ts) |
| Replace two-factor recovery codes | `POST /auth/two-factor/recovery-codes` | `TwoFactorConfirmationRequest` |
| Commit the next [user device state](./developer/user-device-state.md#api) | `PUT /auth/device-state` | [`CommitUserDeviceStateRequest`](../packages/validators/src/request/auth/userDeviceState.ts) |
| Open a [device pairing](./developer/user-device-pairing.md) rendezvous | `POST /auth/device-pairing` | [`CreateDevicePairingRequest`](../packages/validators/src/request/auth/devicePairing.ts) |
| Complete a device pairing rendezvous | `POST /auth/device-pairing/:pairingId/complete` | [`CompleteDevicePairingRequest`](../packages/validators/src/request/auth/devicePairing.ts) |
| Cancel a device pairing rendezvous | `DELETE /auth/device-pairing/:pairingId` | n/a |
| Create an organization | `POST /organizations` | [`CreateOrganizationRequest`](../packages/validators/src/request/organizationProvisioning.ts) |
| Update the organization profile | `PUT /organizations/:organizationId/profile` | [`UpdateOrganizationProfileRequest`](../packages/validators/src/request/organization.ts) |
| Atomically advance a group policy and its signed organization-directory head | `PUT /organizations/:organizationId/groups/:groupId/policy-commit` | [`CommitOrganizationGroupPolicyRequest`](../packages/validators/src/request/principal.ts) |
| Atomically create an organization group and advance its signed directory | `POST /organizations/:organizationId/groups` | [`CreateOrganizationGroupWithPolicyRequest`](../packages/validators/src/request/organization.ts) |
| Delete an organization group | `DELETE /organizations/:organizationId/groups/:groupId` | [`DeleteOrganizationGroupRequest`](../packages/validators/src/request/organization.ts) |
| Bind encrypted roster profile document | `PUT /organizations/:organizationId/roster/:userId` | [`UpdateOrganizationRosterEntryRequest`](../packages/validators/src/request/organization.ts) |
| Require two-factor authentication of a member | `PUT /organizations/:organizationId/roster/:userId/two-factor` | [`UpdateOrganizationRosterTwoFactorRequest`](../packages/validators/src/request/organization.ts) |
| Create container with metadata document | `POST /containers/with-metadata-document` | [`ContainerCreateWithMetadataDocumentRequest`](../packages/validators/src/request/containerMetadata.ts) |
| Share container | `POST /containers/:containerId/share` | [`ContainerMutationRequest`](../packages/validators/src/request/container.ts) |
| Revoke container grant | `POST /containers/:containerId/revoke` | [`ContainerRotationRequest`](../packages/validators/src/request/container.ts) |
| Rekey container | `POST /containers/:containerId/rekey` | `ContainerRotationRequest` |
| Move container | `POST /containers/:containerId/move` | `ContainerRotationRequest` |
| Re-cite a held container's current ancestor path | `POST /containers/:containerId/recite` | [`ContainerReciteRequest`](../packages/validators/src/request/container.ts) |
| Delete container | `POST /containers/:containerId/delete` | [`ContainerDeleteRequest`](../packages/validators/src/request/container.ts) |
| Create document | `POST /documents` | [`DocumentCreateRequest`](../packages/validators/src/request/document.ts) |
| Link document to container | `POST /documents/:documentId/link` | [`DocumentLinkSetMutationRequest`](../packages/validators/src/request/document.ts) |
| Unlink document from container | `POST /documents/:documentId/unlink` | `DocumentLinkSetMutationRequest` |
| Purge a document | `POST /documents/:documentId/purge` | [`DocumentPurgeRequest`](../packages/validators/src/request/document.ts) |
| Sync encrypted Loro updates | `POST /documents/:documentId/sync` | [`DocumentSyncRequest`](../packages/validators/src/request/documentSyncSchema.ts) |
| Initiate multipart blob stage (returns the first parts' upload sources) | `POST /blobs/stages/multipart` | [`InitiateMultipartBlobStageRequest`](../packages/validators/src/request/blob.ts) |
| Authorize a later or renewed direct multipart blob part | `POST /blobs/stages/multipart/:stageId/parts/:partNumber/upload` | [`MultipartBlobPartUploadRequest`](../packages/validators/src/operation/multipartPartUploads.ts) |
| Bind or replace blob attachment (completes a staged upload) | `POST /blobs/:blobId/attachment-bindings` | [`BlobAttachmentBindRequest`](../packages/validators/src/request/blob.ts) |
| Detach blob attachment | `POST /blobs/:blobId/attachment-bindings/:bindingId/detach` | [`BlobAttachmentDetachRequest`](../packages/validators/src/request/blob.ts) |

Read surfaces:

| Capability | Route |
| --- | --- |
| Health check | `GET /` |
| List auth sessions | `GET /auth/sessions` |
| Read two-factor authentication status | `GET /auth/two-factor` |
| Get complete user identity | `GET /auth/user-identity/:userId` |
| Read a user's device chain | `GET /auth/device-states/:userId` |
| Read the caller's device key envelopes | `GET /auth/device-state/keys` |
| Read a pending device pairing rendezvous | `GET /auth/device-pairing/:pairingId` |
| Poll a device pairing rendezvous status | `GET /auth/device-pairing/:pairingId/status` |
| List containers by parent lane | `POST /containers/parent-lanes/query` |
| List container documents by lane | `POST /containers/documents/query` |
| Query container writer projections | `POST /containers/writer-projections/query` |
| Page a container's KEK rotation log | `GET /containers/:containerId/kek-log` |
| Query document writer projections | `POST /documents/writer-projections/query` |
| Query read-only document pulls in batch | `POST /documents/pulls/query` |
| Page a document's DEK rotation log | `GET /documents/:documentId/dek-log` |
| Get a document purge proof | `GET /documents/:documentId/purge` |
| Get document edit attribution | `GET /documents/:documentId/attribution` |
| List document attribution ranges | `GET /documents/:documentId/attribution/ranges` |
| List active document attachments | `GET /documents/:documentId/attachments` |
| List recoverable detached document attachments | `GET /documents/:documentId/attachments/recoverable` |
| Get a recoverable detached attachment download source | `GET /documents/:documentId/attachments/recoverable/:blobId/download` |
| Get recoverable detached attachment bytes | `GET /documents/:documentId/attachments/recoverable/:blobId/bytes` |
| Get a blob download source (API or signed URL) | `GET /blobs/:blobId/download` |
| Get committed blob bytes | `GET /blobs/:blobId/bytes` |
| Get multipart blob stage status | `GET /blobs/stages/multipart/:stageId` |
| Get principal policy bundle | `GET /principals/:principalType/:principalId/policy` |
| Get principal policy member envelopes | `GET /principals/:principalType/:principalId/policy/member-envelopes` |
| Page projection policy history | `GET /principals/history` |
| Page organization policy history | `GET /organizations/:organizationId/policy-history` |
| Get organization data usage | `GET /organizations/:organizationId/data-usage` |
| Page organization pending blob deletions | `GET /organizations/:organizationId/blobs/pending-deletion` |
| Page accessible organization pending blob deletions | `GET /organizations/:organizationId/blobs/pending-deletion/accessible` |
| Reconcile the organization read model | `GET /organizations/:organizationId/read-model` |

The [organization](./glossary/principals.md#organization) directory, group list,
and group memberships have no routes of their own; clients read them from the
[organization read-model feed](./sync/organization-read-model-sync.md).

The [document sync request](./sync/document-link-and-sync-protocol.md) names protocol
fields: `contentKeyEpoch`, `expectedLinkSetManifestHash`, `expectedTargetHash`,
optional `contentKeyBundle`, optional `containerRekeys`, `inlineRekeyCommitId`
exactly when that rekey array is non-empty, optional
`authorizingContainerPathRefs`, `localVersionVector`, optional `minLsn`,
required `supportsPullPagination: true`, optional `pullCursor`, optional
`maxPageUpdates`, optional `processedThroughUpdateId`, and `outgoingUpdates[]`
with a per-update `writeHeader`.
Cursor continuations are read-only. The path references
identify signed [container manifests](./glossary/access.md#access-manifest) already
held by the API; the expected link-set hash pins the server-resolved
[document manifest](./glossary/access.md#document-link-set-manifest). Responses
return `documentId`, `acceptedOutgoingUpdateIds`, `commitLsn`, `commitLsnMode`,
the `contentKeyBundles` array of older
[epochs](./glossary/keys.md#epoch) that served updates cite (empty for an empty
probe or a page at the current epoch; never the epoch the request synced
against), `pullPage: {hasMore, nextCursor, throughUpdateCount, throughUpdateId}`,
and encrypted `updates[]`. The
current bundle and KEK targets are the ones the request named, so the response
does not echo them.

Other route families and API implementation details have their own documents:

- [API implementation guides](./developer/api/README.md): persistence backends,
  primary-only reads, network failures, request cost, and realtime hints.
- [root-operator-api.md](./developer/operations/root-operator-api.md): the root
  operator surface (internal staff and technical support only), root access, the
  root audit trail, and account suspension.
- [organization-memberships.md](./principals/organization-memberships.md): the
  `/organization-memberships` routes.
- [RevenueCat billing](./developer/billing/revenuecat-billing.md),
  [native stores](./developer/billing/revenuecat-native-stores.md), and
  [Stripe Checkout](./developer/billing/stripe-checkout-client.md): the
  `/organizations/:organizationId/billing/**` routes and the
  `/billing/revenuecat/webhook` and `/billing/stripe/webhook` receivers.

## Code Layers

The API is organized in these layers, enforced by `bun run lint:architecture`.

![Six API layers, from the Workers and Bun entry points through routes, services, workflows, and access helpers down to infrastructure adapters, which ApiServiceRuntime injects into the services.](./diagrams/api-code-layers.svg)

### 1. Entry Points

- [`packages/api/src/worker/index.ts`](../packages/api/src/worker/index.ts)
  - the Cloudflare Workers entry that deployed tiers run
- [`packages/api/src/index.ts`](../packages/api/src/index.ts)
  - the Bun local development server
  - owns the HTTP server binding and websocket upgrade handling
- [`packages/api/src/routeApp.ts`](../packages/api/src/routeApp.ts)
  - the reusable HTTP app that both entries serve
  - owns route registration, but not the outer server process

This split lets in-process callers, especially tests, use the HTTP app
without importing a server entry point and its runtime side effects.

### 2. Transport Layer

This is the HTTP-facing layer:
[`packages/api/src/routes/`](../packages/api/src/routes/), request validators,
response shaping, and auth/session middleware.

For service-backed routes, this layer:

- parses and validates the request
- loads auth/session context
- calls a service
- converts service results and errors into HTTP responses
- publishes best-effort [realtime hints](./developer/api/realtime-hints.md) after
  successful document mutations

Document routes own document hint publication: `respondWithDocumentCreate` in
[`routes/documents/mutations.ts`](../packages/api/src/routes/documents/mutations.ts)
calls
[`publishDocumentUpdateCreatedEvent`](../packages/api/src/routes/documents/mutationEvents.ts)
after the service returns, while `createReadModelHintMiddleware` in
[`routeApp.ts`](../packages/api/src/routeApp.ts) verifies and publishes
organization read-model hints after authenticated mutations. A publication
failure does not roll back a committed mutation; realtime hints prompt clients
to fetch verified state.

Routes do not import workflows or access modules. Route-local logic is limited
to thin adapters and simple endpoints that need no service orchestration.

### 3. Application Service Layer

This is the route-facing use-case facade:

- [`packages/api/src/services/auth/`](../packages/api/src/services/auth/),
  [`packages/api/src/services/billing/`](../packages/api/src/services/billing/),
  [`packages/api/src/services/blobs/`](../packages/api/src/services/blobs/),
  [`packages/api/src/services/containers/`](../packages/api/src/services/containers/),
  [`packages/api/src/services/documents/`](../packages/api/src/services/documents/)
- [`packages/api/src/services/jobs/`](../packages/api/src/services/jobs/),
  [`packages/api/src/services/organizations/`](../packages/api/src/services/organizations/),
  [`packages/api/src/services/principals/`](../packages/api/src/services/principals/),
  [`packages/api/src/services/root/`](../packages/api/src/services/root/)
- [`packages/api/src/services/runtime.ts`](../packages/api/src/services/runtime.ts)

This layer:

- accepts validated inputs instead of raw HTTP context
- depends on explicit infrastructure seams from
  [`ApiServiceRuntime`](../packages/api/src/services/runtime.ts)
- delegates transaction orchestration to workflows

App tests that need real backend behavior call `useTestApiAppHandlers`
([`packages/app/test/helpers/msw/server.ts`](../packages/app/test/helpers/msw/server.ts)),
which proxies every API request into
[`createRouteApp`](../packages/api/src/routeApp.ts), so they exercise these
services without a second backend implementation. The multi-party scenarios in
[`packages/bob-and-alice`](../packages/bob-and-alice/) serve the same route app
over real HTTP through the `@tearleads/api/test-runtime` export and drive full
SDK clients against it.

### 4. Workflow Layer

[`packages/api/src/workflows/`](../packages/api/src/workflows/) owns
transaction-scoped orchestration: a workflow opens the transaction when one is
required and passes the same executor through every access-plane read and write
it composes. It is the only production layer that imports
[`access/read`](../packages/api/src/access/read/) and
[`access/write`](../packages/api/src/access/write/). See
[the workflow rules](../packages/api/src/workflows/README.md).

### 5. Access and Domain Helpers

Reusable logic more specific than generic infrastructure but below a use case:

- [`packages/api/src/access/`](../packages/api/src/access/): signed manifests,
  [KEK state](./glossary/keys.md#container-kek),
  [content-key bundles](./glossary/keys.md#content-key-bundle),
  [attachment bindings](./glossary/content.md#attachment-binding), and
  [principal state](./glossary/principals.md#principal-policy-state) and
  [member-envelope](./glossary/keys.md#member-envelope) stores (see
  [the access layout](../packages/api/src/access/README.md))
- [`packages/api/src/documents/`](../packages/api/src/documents/): document
  update storage, sync baselines, and edit attribution

This code models protocol and domain rules, not HTTP transport.

### 6. Infrastructure Layer

This is the lowest layer:

- [`packages/api-shared/src/adapters/postgres.ts`](../packages/api-shared/src/adapters/postgres.ts)
- [`packages/api/src/adapters/keyValueStore.ts`](../packages/api/src/adapters/keyValueStore.ts)
- [`packages/api/src/adapters/pubSub.ts`](../packages/api/src/adapters/pubSub.ts)
- [`packages/api/src/adapters/blobObjectStore.ts`](../packages/api/src/adapters/blobObjectStore.ts)
- [`packages/api/src/adapters/s3BlobObjectStore.ts`](../packages/api/src/adapters/s3BlobObjectStore.ts)
- session token creation in [`packages/api/src/middleware/session.ts`](../packages/api/src/middleware/session.ts)

This layer exposes capabilities, not use-case policy.

## Service Runtime

The service runtime boundary is `ApiServiceRuntime` in
[`packages/api/src/services/runtime.ts`](../packages/api/src/services/runtime.ts).
It injects the infrastructure that application services need:

- database access
- blob object storage
- key-value storage
- event publishing
- session token issuance
- the document sync cursor HMAC key
- `identityTrustDomain`, the configured identity trust domain

This boundary exists so that:

- route handlers and tests call the same service code
- app tests need not import an API server entry point
- MSW needs no second fake implementation of backend behavior

Database-only services keep this facade. They use
[`createDatabaseWorkflowService`](../packages/api/src/services/databaseWorkflowService.ts)
to select `runtime.db` without repeating a delegate-only wrapper. Production
routes must not bypass the service boundary by importing workflows or selecting
the database themselves.

Rule: a use case important enough to test from app UI through MSW lives in a
service module, not only in a route body.

## Service Coverage

The service layer covers these route-backed capabilities:

- auth challenge, verify, register, two-factor setup/management, user-identity
  lookup, user device-state chain commits/reads, and device-pairing rendezvous
- multipart [blob staging](./glossary/content.md#blob-stage), blob downloads,
  raw blob byte reads, pending blob deletion listings, attachment binding, and
  detach mutations
- container creation, metadata-document creation, listing, sharing,
  [rekey](./glossary/keys.md#rekey), movement, re-citation, deletion, KEK-log reads,
  replacement lineage, and document listing
- document creation, sync storage, batched read-only pulls (`/documents/pulls/query`),
  DEK-log reads, purge,
  [writer projection](./glossary/sync.md#writer-projection), and edit attribution
- active document attachment listing and 24-hour recoverable detached attachment
  listing, download sources, and byte streams
- document link and unlink mutations
- principal policy reads and writes, and projection policy history
- organization creation, profile, roster, group-authoring, data-usage, policy
  history, and membership operations, plus the organization read-model feed
  backed by roster rows and reserved `Admins` / `Members` group policy
  reachability; grant and user-detail presentation derive from the local
  projection and have no HTTP routes of their own
- organization billing and the billing webhooks
- scheduled job-run tracking and retention (`services/jobs/`)
- root operator lookups, reports, and account suspension

The session routes are route-local. `logout` composes `requireAuth` and
`destroySession` directly, and `/auth/sessions` delegates to injected session
listing and destruction dependencies rather than application-service logic.

Container list and container document listing pass their injected runtime
executor through the access helpers they call, so in-process callers use the
same injected database adapter inside those service paths.

Auth challenge and verify services return service-level success results and
typed service errors. Their routes own the HTTP status and response-body
mapping.

The container mutation workflow creates container metadata documents and
persists them through the helpers under
[`packages/api/src/workflows/containers/mutations/shared/`](../packages/api/src/workflows/containers/mutations/shared/).
Auth registration and `POST /containers/with-metadata-document` reach that
workflow code without importing from [`routes/`](../packages/api/src/routes/).

API route tests, API integration helpers, and in-process API integration tests
call [`routeApp`](../packages/api/src/routeApp.ts) directly instead of importing
a server entry point.

Blob staging lives in blob services. The `/blobs/stages/multipart` routes
validate request shape and map service errors to HTTP responses, while the
services own digest and byte-length validation, staged-row creation,
object-store multipart state, per-part signed upload URLs, and completion. The
client supplies the destination organization from the verified document
projection. Stages persist that organization, use
`organizations/<organizationId>/blob-stages/<stageId>` keys, and can only be
promoted into that organization. The full key is preserved in `blobs` and
`blob_audit_objects` through physical deletion retries.
[Organization purge](./developer/billing/billing-lapse-recovery.md) also expires
its staged uploads and waits for their object-store cleanup.

Document attachment listing lives in a document service. The
`/documents/:documentId/attachments` route maps service errors to HTTP
responses, while the service owns document-read authorization and active
attachment binding lookup through the injected runtime database. It also loads
the latest [blob content-key bundle](./glossary/keys.md#blob-content-key-bundle)
for each active blob from the blob content-key store, so callers do not rely on
encrypted blob bytes to carry key material.

Blob reads live in blob services. The `/blobs/:blobId/download`
JSON route and the `/blobs/:blobId/bytes` octet-stream route map service errors
to HTTP responses, while the services own blob-read authorization, committed
blob lookup, object-store reads, and digest recalculation through the injected
runtime database. The download route returns either an API byte source or a
signed object-store URL. Blob reads return only committed encrypted bytes and
digest metadata; blob key bundles come from attachment listing responses (bind
responses acknowledge by hash).

Document creation and sync writes are signed mutation services. The document
route validates request shape and maps service errors to HTTP responses. The
[`services/documents/documentMutations`](../packages/api/src/services/documents/documentMutations.ts)
facade delegates to
[`workflows/documents/mutations`](../packages/api/src/workflows/documents/mutations/),
which owns transaction boundaries and composes manifest verification,
[content-key target](./glossary/keys.md#key-target) validation,
[write-header](./glossary/content.md#signed-write-header) verification, and
update storage through the access layer. The neutral `documentUpdateStore` owns
causally-missing update reads for sync responses.

Blob attachment mutations are signed blob services. They own server-visible
attachment binding changes, staged blob promotion, blob key-target validation,
and blob reachability cleanup.

## Why `routeApp` Exists

`routeApp` lets these callers share one transport definition:

1. the Workers entry in [`worker/index.ts`](../packages/api/src/worker/index.ts)
   and the Bun server in [`index.ts`](../packages/api/src/index.ts)
2. in-process test proxying from the app test harness
3. route-level API tests

Without it, importing the app from tests pulls in process-level concerns that
do not belong in a lightweight in-process test path.

## Testing Model

- **Route tests** verify request validation, auth middleware behavior, and
  response codes and shaping.
- **Service tests** verify use-case behavior, transactional correctness, and
  orchestration across domain helpers.
- **App tests** verify real UI flows. MSW answers with canned fixtures by
  default; a test that needs real request/response semantics calls
  `useTestApiAppHandlers` to proxy into `routeApp`.

Canned handlers return fixtures only. Behavior that needs backend semantics
goes through the proxy, so MSW never becomes a second backend implementation.

## Design Rules

1. Hono route files stay thin.
2. Services accept validated arguments, not `Context`.
3. Services depend on explicit runtime interfaces, not hidden globals where
   practical.
4. Workflows own transactions; only workflows compose access reads and writes.
5. Domain helpers model access/document/attachment logic and remain reusable.
6. Infrastructure adapters do not own business policy.
7. App-side integration tests call shared service logic or `routeApp`, not a
   server entry point.
8. Protocol planes can cross service boundaries, but transport concerns do not
   leak downward.
