# Profile document identity and discovered-row reuse

[`ProfileDocumentIdentity.tla`](./ProfileDocumentIdentity.tla) models the
identity-selection seam shared by roster and organization profile creation.
An existing materialized profile must reopen through its actual persisted local
ID, not attempt another birth at the preferred creation-local ID. This is not
an alias merge or a new permission to adopt arbitrary remote documents.

## State and orderings

The bound is one request, two local IDs, three nonempty remote identities, and
one scope-generation change. Initial scenarios cover a fresh birth, a
previously discovered alias, preferred records with current or recovery
identity, a recovery-only alias, an explicit profile pointer with an unrelated
record occupying the preferred ID, an unavailable explicit pointer, and a
birth racing one discovery. Current identity outranks recovery identity,
which outranks planned derivation. A known pointer outranks the unrelated
preferred record; an editor's explicit open cannot create a missing target.

Pointer scenarios represent editor opens, not the creation factory. The
resolver may classify an absent record as creatable; the editor must reject
that classification. `FinishLookup` includes this caller decision. The
creation factory's fresh path has no explicit pointer in this bound.

The racing scenario has separate lookup-start and lookup-completion actions.
Discovery may materialize the alias before the lookup, after a captured miss,
or after birth. The birth transaction checks again: a late alias refuses a
second birth, while discovery following birth uses the existing local row.
No discovery or open action merges histories or replaces retained content.
The payload token stands for names, addresses, unknown rows, and other existing
content; it is opaque, not a model of Loro operations or CRDT convergence.

Scope expiry may occur between any local steps. Lookup completion, opening,
birth, and open completion must still belong to the captured request. All
reads and opens are assumed to use the workflow runtime captured at entry;
the model does not simulate a mutable SDK facade or a second database. Runtime
capture and caller-generation wiring still need implementation regressions.

## Production mapping

The app seam is
[`engineOrgProfileDocuments.ts`](../../../../packages/app/src/stores/org-manager/engineOrgProfileDocuments.ts),
paired with the pure metadata helpers in
[`profileDocuments.ts`](../../../../packages/app-domain/src/stores/org-manager/profileDocuments.ts).
The editors resolve and admit existing targets through
[`profileDocumentBinding.ts`](../../../../packages/app/src/mini-apps/org-manager/profile/profileDocumentBinding.ts),
with request-tagged completion in
[`profileDocumentRequestMachine.ts`](../../../../packages/app/src/mini-apps/org-manager/profile/profileDocumentRequestMachine.ts).
Both find the row that owns a profile through
[`findEngineDocumentOwner`](../../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentQueries.ts).
The Rust engine birth transaction is
[`create_and_persist_session`](../../../../packages/core/crates/tearleads-engine/src/editing/session_persist.rs),
and discovered-row reconciliation lives in
[`resolve_discovered_doc_record`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt.rs).

| Model action or predicate | Production seam |
| --- | --- |
| `FinishPreferredRead`, `ResolvedIdentity` | [`findEngineDocumentOwner`](../../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentQueries.ts) choosing a known pointer or persisted engine document identity before [`deriveStableDocumentId`](../../../../packages/client-sdk/src/data/documents/shared/stableDocumentId.ts) |
| `BeginLookup`, `FinishLookup` | the engine's lookup of one document by its remote ID, in any folder and of any kind, via [`findEngineDocumentOwner`](../../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentQueries.ts) inside [`resolveEngineProfileBinding`](../../../../packages/app/src/mini-apps/org-manager/profile/profileDocumentBinding.ts) and [`resolveExistingProfileOwner`](../../../../packages/app/src/stores/org-manager/engineOrgProfileDocuments.ts), checking `stillCurrent` after awaits |
| `OpenExisting`, `FinishOpen` | [`ensureEngineRosterProfileDocument`](../../../../packages/app/src/stores/org-manager/engineOrgProfileDocuments.ts) and [`ensureEngineOrganizationProfileDocument`](../../../../packages/app/src/stores/org-manager/engineOrgProfileDocuments.ts) reopening through `getOrCreateEngineDocumentStore` and `ensureInitialized`, without applying creation seeds to an existing row |
| `ExplicitPointerNeverCreates` | [`RosterProfileEditor`](../../../../packages/app/src/mini-apps/org-manager/directory/RosterProfileEditor.tsx) and [`OrganizationProfileEditor`](../../../../packages/app/src/mini-apps/org-manager/organization/OrganizationProfileEditor.tsx) use [`useProfileDocumentBinding`](../../../../packages/app/src/mini-apps/org-manager/profile/profileDocumentBinding.ts); [`resolveBinding`](../../../../packages/app/src/mini-apps/org-manager/profile/profileDocumentBinding.ts) accepts only an existing identity before mounting [`DocumentsProvider`](../../../../packages/app/src/stores/documents/DocumentsProvider.tsx) |
| `AttemptBirth` | [`resolveExistingProfileOwner`](../../../../packages/app/src/stores/org-manager/engineOrgProfileDocuments.ts), [`DocumentSessionManager.open_session`](../../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs), and [`create_and_persist_session`](../../../../packages/core/crates/tearleads-engine/src/editing/session_persist.rs) refusing duplicate remote-alias births under [`run_in_savepoint`](../../../../packages/core/crates/tearleads-client/src/repos/mod.rs); concurrent same-local winner restoration is outside this bound |
| `BeginLookup`, `OpenExisting`, `AttemptBirth` (CLI seeder) | [`seed_roster_profiles_online`](../../../../packages/core/crates/tearleads-engine/src/seed/roster/roster_profiles.rs) finds a held profile with [`find_document_by_server_id`](../../../../packages/core/crates/tearleads-client/src/repos/documents.rs) and passes its actual local ID to [`seed_one_document_online`](../../../../packages/core/crates/tearleads-engine/src/seed/runner/runner_online_docs.rs), which leaves an existing row alone and otherwise creates the profile at the preferred local ID |
| `Discover` | [`resolve_discovered_doc_record`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt.rs) and [`apply_document_lane_page`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_docs.rs) retaining the existing local row or leaving a matching pending birth to its retry |
| `ExpireScope`, `AbortStale` | caller generation or runtime expiry observed through `stillCurrent`; [`transitionProfileDocumentRequest`](../../../../packages/app/src/mini-apps/org-manager/profile/profileDocumentRequestMachine.ts) rejects obsolete completions and `useProfileDocumentBinding` masks obsolete results during render |
| Runtime capture (boundary assumption) | `Documents.workflowRuntime` and the `workflowRuntime` option on `Documents.open` pin the database used throughout the request |

The birth transaction only probes current remote bindings, not recovery-only
aliases. Recovery aliases are found by the app's identity resolver before
birth. The model's discovery action abstracts a materialized result; it does
not skip the SDK's pending-create adoption rules. Local birth and remote
binding are collapsed into one successful fresh-profile outcome.
The model has no competing birth at the preferred local ID. It therefore does
not cover the SDK's `null` same-local winner result or restoration of that
winner's durable history; implementation tests must cover that path separately.

The command-line seeder (`tearleads seed --roster`) creates roster profiles the
same way, for members whose roster entry has no profile yet, so it never meets
the pointer scenarios. It has no changing scope, and it runs no discovery
between its lookup and its birth, so the racing scenario does not arise. Its
birth write does not check for a remote alias, so `ReuseDiscovered` alone keeps
`NoDuplicateStreamBirths` true there. The lookup reads current remote bindings
only, so it does not find a recovery-only alias.

Binding the opened profile to the roster entry, in the app and in the seeder,
comes after `FinishOpen` and is outside the model. Tests cover the seeder's
reuse and binding in
[`tests_roster_profiles.rs`](../../../../packages/core/crates/tearleads-engine/src/seed/tests/tests_roster_profiles.rs).

Besides these seams, only the provisioning persist (registration or
organization creation) writes the organization profile at its preferred local
ID. Member changes once opened it
there to push the profile after the commit. An install that held no row under
that ID, such as a fresh login, then birthed an empty profile whose create the
API refused with `409 document_manifest_already_exists`
([#3257](https://github.com/a2f0/tearleads/issues/3257)). Provisioning commits
the profile with the organization, so member changes no longer open it.

## Checks and fault sensitivity

The configuration checks unique local birth per remote stream, the independent
expected-identity oracle, retained payload, explicit-open refusal of creation,
and absence of stale decisions or published results.
`RequestedProfileEventuallyOpens` also requires a ready result under a stable
scope and weakly fair local work. It covers the fresh and existing-materialized
scenarios, including discovered and recovery aliases and an occupied wrong
preferred ID; a resolver that refuses every alias cannot pass.

The racing and missing-pointer scenarios are excluded from that liveness
obligation. An explicit open of a missing target must refuse. Discovery
landing after a negative lookup may safely refuse that invocation. A later
caller can resolve again, but this model does not assume an automatic retry or
promise that one invocation transparently recovers that race. The factory's
bounded re-resolution after refused initialization is an implementation path,
not a liveness guarantee proved by this model. Network progress,
hydration of remote shells, deletion during lookup, access changes, and
unbounded concurrent requests are outside the bound. Local awaits are assumed
to return successfully for the positive completion property; fresh-profile
completion abstracts successful remote creation as part of finishing open.

Registered controls change one rule at a time:

| Changed rule | Required violation |
| --- | --- |
| `AllowPointerBirth = TRUE` | `ExplicitPointerNeverCreates` |
| `PreferKnownPointer = FALSE` | `ResolvedTargetIsExpected` |
| `RespectPersistedIdentity = FALSE` | `ResolvedTargetIsExpected` |
| `ReuseDiscovered = FALSE` | `RequestedProfileEventuallyOpens` |
| `CheckCurrentScope = FALSE` | `NoStaleEffects` |
| `PreserveExistingPayload = FALSE` | `ExistingPayloadSurvives` |
| `RefuseAliasBirth = FALSE` | `NoDuplicateStreamBirths` |

These checks are bounded exploration, not an implementation refinement proof
or a cryptographic proof. The map linter checks symbol existence, not semantic
equivalence; runtime tests must exercise both profile kinds and explicit
editor opening separately from creation.
