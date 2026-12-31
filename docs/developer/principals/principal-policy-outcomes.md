# Principal policy commit outcomes

A client may lose an HTTP response after a standalone [organization
policy](../../glossary/principals.md#principal-policy-state), a compound
group-and-organization policy request, or group creation/deletion commits.
Retrying the exact request returns its original acknowledgement even after later
policy versions commit. A durable receipt, written in the same transaction as
the policies, binds the entire canonical request, authenticated requester,
[organization](../../glossary/principals.md#organization), and target group when
applicable. Separate hash domains distinguish standalone, compound, creation and
deletion requests. Existing mutation locks serialize concurrent exact retries. A
replay does not change current [heads](../../glossary/sync.md#head) or publish
another access or sharing notification. These receipts report historical
outcomes; they do not establish current authority or authorize a newly
constructed request. The authenticated requester must still be a current
[organization
administrator](../../glossary/principals.md#organization-admins-group) to read a
receipt; a revoked requester receives 403, not a claim that the commit rolled
back. Reading an existing acknowledgement neither requires current sync
entitlement nor reruns roster billing checks. Invalid stored receipts [fail
closed](../../glossary/access.md#fail-closed). Compound container results still
require their original acknowledgement rows, so purging an organization cannot
leave a response in an embedded copy. Group deletion removes that group's
compound and creation receipts. Deletion receipts keep a null database group ID
so removing the group cannot delete the acknowledgement; the hash still binds
its exact target. Organization purge removes these receipts together with
standalone receipts. A null database group ID therefore does not identify the
operation domain.

Clients must preserve the authored request while its outcome is unknown. The
SDK's principal policy journal does this for compound requests, group creation
and group deletion, which are all that it sends, except for a [key
rotation](#durable-principal-requests). See [HTTP acceptance
evidence](../../principals/principal-history-acceptance.md) for the complete
revocation and recovery scenario.

Receipts survive until their group or organization is deleted. Expiring them on
a time limit would make an old unknown outcome indistinguishable from a failed
commit. Each receipt stores only one or two exact public state references.
Replay checks that each reference is the head the receipt-authenticated request
commits to, loads that immutable state, and returns the same
[head acknowledgement](../../principals/principal-history-transport.md#mutation-acknowledgements)
as the original response: the head, the state's server-assigned `createdAt`,
and the container results still held for that head. The receipt keeps no
payload, [member envelope](../../glossary/keys.md#member-envelope), projection,
[grant](../../glossary/access.md#grant) or container-result copy, and replay
rebuilds none of them, so [rotation](../../glossary/keys.md#rotate) can remove
superseded envelope rows without losing the original acknowledgement. Reference
substitution or missing immutable state fails closed, and the stored signature
must equal the request's, since the state hash alone cannot authenticate
signature bytes. Storage still grows by a fixed-size record per accepted
commit.

## Group creation and deletion transport

Creation and deletion use the bounded history transaction runner. A validated
202 or coded 503 with `committed:false` is emitted only after rollback,
including any new group, deletion, directory successor,
[read-model](../../sync/organization-read-model-sync.md) change and receipt. The
API client retries only validated [preparation
continuations](../../principals/principal-history-transport.md#preparation-continuations)
with the original request bytes and identity. Its
`createOrganizationGroupResult` and `deleteOrganizationGroupResult` methods
preserve unknown outcomes and accept cancellation options; the nullable methods
delegate to those results.

Creation receipts return the original group summary and directory head, even
after later policies advance. Deletion receipts return the original directory
head after the group is gone. Neither creates another read-model change on
replay. Both require current administrator access under mutation locks.
The runtime journals these operations in the same durable organization lane as
compound policy requests.

## Durable principal requests

The [`Tearleads`](../../../packages/client-sdk/src/Tearleads.ts) runtime saves
the complete JSON request before submitting a compound policy, group creation or
group deletion mutation. The engine undoes what else a step has written when its
request leaves, and [keeps this
row](../../../packages/core/crates/tearleads-runtime/src/org/commands_remote_rotation_marker.rs),
so it is there if the app closes before the answer arrives. If the row cannot be
kept, the request is not sent.

A standalone or background
[key rotation](../client-sdk/runtime-behavior.md#key-rotation-after-a-removed-device)
(`flushPersonalOrgRotation`) is the exception: its request is not kept on disk
across a yielding step; if the app closes meanwhile, a later check finds the
groups that still have an old key. When a personal-organization rotation runs
inline inside `removeDevice` and its commit `PUT` gets no clear answer,
however, the removal commits its savepoint together with that rotation's journal
row, and the follow-up rotation resends and settles it.

A separate signature by the local actor authenticates the whole wire body,
including ciphertext and envelopes outside individual state signatures. Its
domain binds the API [identity trust
domain](../client-sdk/trusted-user-identity.md), organization, actor and signing
fingerprint. The local SQLite executor owns the journal; a captured
database/session generation guards every write and dispatch. It requires the
same signing identity after restart. Sealing verifies the new journal signature
against the actor's public key before claiming its lane, so a mismatched signing
key pair cannot create unreadable work.

One unresolved request owns each actor/organization lane. A concurrent author
cannot replace it. Cache resets retain authored work. The engine
[resolves it](../../../packages/core/crates/tearleads-runtime/src/org/commands_remote_org_unanswered.rs)
before it reads the policies for another group change, creation, deletion or
group share, and before a key rotation. It does not do so on its own when the
app starts: the saved change waits for the next one, or for a retry in Org
Manager. Read-only policy verification never triggers recovery or submits saved
work. Recovery resends only the authenticated saved body and verifies the exact
receipt artifacts. It neither reruns the original application callback nor
invents a complete verified history from the receipt. Current
[checkpoints](../../glossary/sync.md#checkpoint) are left to ordinary verified
recovery, so an older receipt cannot roll them back.

Calls sharing an executor and scope serialize submission, recovery and explicit
abandonment. Recovery waits for an owned dispatch instead of sending it again.
This in-memory wait does not span separate executors or tabs; durable claims and
server transaction receipts still protect concurrent transport attempts. The page
[waits 30 seconds](../../../packages/client-sdk/src/engine-workflows/engineWorkflowDispatch.ts)
for a submission or a recovery, which no option changes. The engine goes on with
the request after that, so the change may still be made. Read-only inspection
can observe an in-flight request without waiting for its acknowledgement. Retry,
abandonment and discard still wait for an owned dispatch.

A known first-attempt refusal or cancellation before dispatch retires the
journal. A disconnected request, an invalid acknowledgement or an expired
lifetime leaves it pending. Once an outcome is uncertain, a later refusal
cannot prove that the first attempt rolled back: a requester who is no longer an
administrator, for example, is refused before the server looks for the receipt.
The [organization's signed
history](../../../packages/core/crates/tearleads-engine/src/admin/policy_journal_settlement.rs)
does. Every saved change carries the organization's next signed state, which
the server stores in the same transaction, one state for each version. After a
refusal with 400, 401, 402, 403, 404 or 409, or for a missing second factor or a
suspended account, the engine reads and verifies that history. A 401 only says
that the session has ended. The history cannot be read without one either, so
the record then stays.

- The state of the saved change is there. The change was made, and its record
  goes.
- Another state has that version. The change was not made and cannot be made any
  more. Its record goes, and a `group_change_not_made` notice tells the user.
- No state has that version yet. The change was not made. Its record goes with
  the same notice, and the next change takes that version.
- The history cannot be read or verified. The record stays.

Org Manager shows the notice above its pages, for the organization that is open,
and Explorer shows it under Recovery. It is one notice, so dismissing it in one
removes it from the other as well, once that has read its list again.

Any other failure keeps the record, including 429 and the coded rollback 503. A
rotation that nobody asked for starts again by itself, so it leaves no notice.
One gap remains if no state has that version yet: a first request that is still
on its way can arrive after the refusal and before the next change. The notice
was wrong then, and Org Manager shows the change.

Corrupt authored work is retained and rejected before network submission. The
next group change waits until the user discards it. A lifetime change also
preserves a definitive refusal whose old scope can no longer clear the record; a
fresh scope must recover it or explicitly abandon it.

Hosts can inspect authenticated work with
[`read_journaled_principal_mutation`](../../../packages/core/crates/tearleads-engine/src/admin/policy_journal.rs).
After an explicit user or host decision, `abandon_journaled_principal_mutation`
requires that exact inspected request and `acknowledgeUnknownOutcome: true`. It
stops local retries without asserting rollback or undoing a remote change.
Automatic recovery never abandons work whose outcome is unknown. Changed
requests, corrupt records and expired lifetimes cannot use this helper to erase
the saved operation. The next mutation still reads and verifies current policies
before authoring. Hosts should handle pending-mutation and unknown-outcome
results from
[`principal_policy_journal.rs`](../../../packages/core/crates/tearleads-client/src/repos/principals/principal_policy_journal.rs)
and
[`policy_journal.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_journal.rs)
across all runtime policy API variants.

Org Manager inspects pending work through the organization facade, except while
a change is under way, whose own record is there until the answer arrives. It
offers a retry of the saved change and an explicit stop-retrying confirmation
that explains that a remote change is not undone. Success refreshes the current
organization view. A changed identity or organization invalidates delayed reads
and actions. Runtime policy writes require an authenticated signing identity, a
trusted API origin and ready local storage; missing journal custody refuses
before HTTP. Inspection without that scope reports no inspectable work. Hosts
using a relative API base without a browser origin must supply an absolute
trusted API URL. Malformed or stalled preparation responses also retain the
request conservatively; an invalid or incomplete 202 exchange is not a validated
terminal rollback receipt. Unlisted failures of a first attempt, including HTTP
404 and 429, conservatively retain the request as uncertain; an intermediary's
status alone does not prove server rollback.

Unreadable records remain blocked from submission. Inspection reports an
[`UnreadablePrincipalMutationError`](../../../packages/client-sdk/src/data/principals/principalMutationJournalRecord.ts)
with an opaque identifier of the exact local bytes and distinguishes
authentication failure from an authenticated unsupported format.
[`discard_unreadable_journaled_principal_mutation`](../../../packages/core/crates/tearleads-engine/src/admin/policy_journal.rs)
and the organization facade's `discardUnreadablePolicyMutation` require that
identifier and explicit unknown-outcome acknowledgement. They discard only the
unchanged, still-unreadable record and do not submit it or change policy pins.
Org Manager exposes the same confirmation for this case.

Journal scope includes the API origin and signing fingerprint. A different
origin or rotated identity does not inherit or replay the former scope's
records; those rows remain until the former scope is restored or the database is
explicitly reset. Auth-token renewal within the same signed identity and
organization preserves journal custody and the pending-work facade's captured
lifetime, so a definite initial authentication refusal can retire its request
after renewal; a later operation must not replay that refused change. Identity,
organization, authentication-state or database changes still expire custody,
even if the original scope is restored before the response arrives. History
verification retains its separate, stricter token lifetime. A fresh runtime can
recover uncertain signed bytes in the same identity scope.

Engine callers use
[`submit_journaled_principal_mutation`](../../../packages/core/crates/tearleads-engine/src/admin/policy_journal.rs)
and `recover_journaled_principal_mutation` with an explicit
`PrincipalMutationJournalScope`. Supply a stable trusted scope, the actor's
signing key pair, durable `ExecSql`, a lifetime guard, and a status-bearing API
submission function. Resolve pending work before preparing a new request and
keep API-client failure classifications intact. The helpers return ordinary
receipts, not verified policy capabilities. If a submission adapter throws, the
saved request remains unresolved and the helper throws
`PrincipalMutationOutcomeUnknownError` with the original error as its cause. A
thrown exception cannot establish that dispatch did not commit. The three
operation kinds share the same lane and require an explicit signed operation
kind: `compound`, `group-create` or `group-delete`. Missing or unsupported kinds
are rejected. Recovery dispatches only that authenticated route and checks the
matching receipt before removing the journal row. Group creation also checks the
exact authored genesis against the returned summary; deletion checks both
organization and deleted group IDs.

The engine's
[journal tests](../../../packages/core/crates/tearleads-engine/src/admin/tests/admin_policy_journal_tests.rs)
answer a request with 503, find the row still saved, send it again and see the row
go with the receipt. The API's tests replay [compound
requests](../../../packages/api/src/routes/principals/policyCommitOutcome.test.ts)
and [group creation and
deletion](../../../packages/api/src/routes/organizations/groups/groupOperationOutcome.test.ts)
after later policies have committed. Other engine
[tests](../../../packages/core/crates/tearleads-runtime/src/org/groups/tests_remote_org_group_unanswered.rs)
start it again on the stored rows of a change without an answer, and send the
change again. No test ends an SDK process in the middle of such a request, and
none establishes that a browser's OPFS database has the row on disk by then.
