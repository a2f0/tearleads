# Document purge verification

Document purge is a signed terminal event committing the document
[head](../glossary/sync.md#head) and sole [authorizing
container](../glossary/access.md#authorizing-container-path) head. Its signer
must have admin access through that path. The API retains evidence after
deletion. Full history requires a prior signed-head observation by that caller.
A hash-only snapshot cannot advance a
[checkpoint](../glossary/sync.md#checkpoint).

## What a proof has to follow from

A coded not-found response only prompts proof fetching. Every signature in a
proof can be valid and still say nothing about this document: the server can make
up a person, a folder and an organization. So the client compares the proof with
what this device has verified itself, and takes nothing of that from the proof
([`sync/purge_standing.rs`](../../packages/core/crates/tearleads-engine/src/sync/purge_standing.rs),
[`sync/purge_path.rs`](../../packages/core/crates/tearleads-engine/src/sync/purge_path.rs)):

- **Organization.** It is the one that this device knows the document or its
  folders in.
- **Document head.** It is the pinned one, or every signed transition leads to
  it from the pin. A device without a pin needs them all, from the signed
  genesis on.
- **Folder path.** Its root folder has a pin here. A head that is new
  here is reached by the signed history in the proof, and every folder on the
  path descends from what the document's history cites.
- **People.** The key of a person whom this device has not met is accepted only
  if a verified group or folder state commits to it. The server's directory alone
  does not count, and nobody is pinned because of it
  ([`sync/purge_signers.rs`](../../packages/core/crates/tearleads-engine/src/sync/purge_signers.rs)).
  A group that this device has never verified is not loaded for a proof.

### A later pinned head on the path

The signer chooses the date of a purge, so nothing orders it relative to a later
head of a folder that this device has pinned. The later head decides. The client
reads the lowest such folder once, also for further documents of it in the same
sync, and accepts the deletion only if both hold:

- **Every folder is still where the proof has it.** Otherwise a server could hold
  back a proof and serve it after the user has moved the folder out of the Trash.
  A folder that was moved out and back in again counts by its last place.
- **The signer may still delete there.** Otherwise somebody who has lost access
  could sign with an old date. Changes of members, keys or names that leave the
  signer an admin do not stop an honest deletion.

### What happens if it does not

| The proof | What the client does |
| --- | --- |
| Contradicts something this device has verified: another organization, a fork or an older head of the document or a folder, a key other than the one a signed state commits to | It keeps the copy and records one security incident for the document |
| Cannot be connected with what this device has verified, or a later head decides against it | It keeps the copy without an incident and without an automatic retry loop |

In both cases nothing of the proof is pinned. The copy can be read and edited,
and shows that the document is no longer on the server. Everything is compared
again inside the atomic local-deletion transaction, so a checkpoint that moves
in between rolls back the teardown.

Some honest deletions stay unproven, and their copy stays until the user removes
it: one by a person who had lost access by the time this device read the folder,
one authorized only by a group that this device has never verified, and one
whose full history the server does not serve to a device that never pinned the
document.

A deletion that the client makes itself goes by the same rules. Once the folder
of a document is deleted too, the server has no projection of it left to serve,
so the path that came with the proof is compared with the pins alone. An
unsigned not-found answer never removes a copy. A proof that is refused during a
deletion is recorded under the same rule as in the document's own sync.

## Records of earlier builds

Earlier builds accepted the proof of a deletion in any organization. A server
could make one up in an organization of its own, and the device then removed its
copy and recorded the document as deleted for good. A document never changes its
organization, so such a record contradicts the head that the device had verified
before. The rows do not tell which of the two is false, because a server can
have planted either. Only the signature under the first state of an
organization's policy does: if the user founded the organization in which the
device knows the document, the deletion elsewhere is false
([`sync/false_deletions.rs`](../../packages/core/crates/tearleads-engine/src/sync/false_deletions.rs)).

- Each start looks for such records with one local query. Without one, nothing
  is requested. With some, the sync reads the policy of each organization in
  question once, and only if the user has signed in on this device with their
  own key.
- `tearleads backup`, which keeps its database between runs, looks for them in
  each run that syncs, for the organizations it backs up. It does so before it
  asks which documents there are, so that a document that was taken back is
  already in the archive of the same run
  ([`online_sync_false_deletions.rs`](../../packages/core/crates/tearleads-cli/src/online_sync_false_deletions.rs)).
- If the user founded it, the record and the head of the other organization go,
  the copy is no longer marked as deleted, and every folder of the true
  organization is listed once from its beginning, because a deletion leaves no
  trace of the folder. The verified head stays, so nobody can serve an older
  state afterwards. Edits that were never sent wait until the folder is listed
  again.
- If somebody else founded it, nothing is taken back. The device records a
  security incident and leaves the decision to the user.
- Either answer is kept, so each deletion is looked into once. A refusal or an
  answer that cannot be verified changes nothing and is asked for again at the
  next start. After a lost connection, or while a second factor is missing, the
  sync asks again by itself.

## Before a purge is signed

A purge is permanent, and the folder a document is shown in comes from an
unsigned listing that may be old or false. The listing therefore only says what
the user selected. The Explorer reads it again when the user confirms
([`modal/actions.ts`](../../packages/app/src/mini-apps/explorer/modal/actions.ts)):
a folder that left the Trash while the dialog was open is not deleted. Right
before signing, the client compares the selection with
the document's verified head, which must not be older than its own checkpoints
([`sync/purge_placement.rs`](../../packages/core/crates/tearleads-engine/src/sync/purge_placement.rs)):

- The document has no signed link outside the folders being deleted.
- The signed path runs through the selected folder, below the parent it was
  selected in.
- If the folder was shown in the Trash, the signed path runs through that Trash,
  and the Trash has its slot in its own signed state.

If any of this fails, or the user may no longer read the document, nothing is
signed. The client sets the document's local
folders to the signed ones, unless a move made on this device is still to be
sent, counts the document as kept, and goes on with the rest. A note made on this
device whose document somebody else created is kept too: it is freed from that
document first, as [TLP-04](../protocol-specification/tlp-04-document-sync.md)
describes. An unlink is checked
the same way against the exact head that it is signed for. The API refuses a purge
or unlink signed for an older head, so a move that commits in between also keeps
the document. Its local folders are then corrected by the next sync.

An unsigned listing can still hold a deletion back. If a listing shows a folder
in another place than its newest verified head, the client leaves that folder and
all that is in it out of the deletion until a read of the head has settled where
it is
([`list_folders_in_doubt`](../../packages/core/crates/tearleads-client/src/repos/listed_places.rs)).
Somebody may have restored it after the run had read its path. A folder in it that
was never sent is kept as well, although deleting it needs no request.

A document in several selected folders is taken out of them one by one. After
each unlink the client shows it in a folder that the verified head still names,
so that it does not hold back the one it has left if a later step is refused.

Two things have no signed links to compare:

- **A document that was never sent** goes by the signed path of the folder it is
  in, which is read again first.
- **An empty folder** is deleted by a [signed
  event](../keying-design/signed-container-deletion.md) that names its whole path.
  The client signs only if the expected folder is on the path that it has
  verified, and the API refuses the event if that path is no longer the current
  one. Then the client reads the path and checks it once more. A folder inside
  the Trash is deleted only once the Trash has been verified, by a document purged
  from it or by its own signed path. If a folder in the Trash was selected, its
  path is read again for this.

If the signed path that decides cannot be read, nothing is deleted on it, also
when the server only says that the folder is gone.

The check runs for each document right before its own purge, not for all of them
up front. If a deletion is interrupted, some documents may already be purged while
others remain, but each of them was verified to be in the selection.

### A deletion in several runs

One run of the engine sends at most 24 requests, which is enough for nine
documents. It is that short because the engine starts a run over after each
answer and prepares every earlier step again. A run also begins nothing new after
15 seconds, since its caller waits only 30 seconds for it. What the user selected
is read once, when the deletion starts
([`sync/purge_selection.rs`](../../packages/core/crates/tearleads-engine/src/sync/purge_selection.rs)):
the documents, the folders, and where they were. A run that has no requests left
hands back what it has not reached, and the caller starts the next run with that
([`engineContainerPurge.ts`](../../packages/client-sdk/src/engine-workflows/containers/engineContainerPurge.ts)).

- A run reads the folders that it still has requests to delete in one request. If
  that alone takes up its time, it deletes one of them all the same, so that every
  run gets further.
- Nothing about the deletion is stored. If the app closes between two runs, what
  was purged is gone, the rest is still in the Trash, and emptying the Trash again
  starts a new deletion.
- If one request alone takes so long that the caller stops waiting, the engine
  still finishes that run and stores what it did. No other run follows, and the
  caller learns of it through `onUnanswered`.
- If the user stops the deletion, no further run starts, also not one that still
  waits for its turn. A run that has started goes on to its end, because it is one
  command of the engine.
- What is moved into a selected folder after the start is not deleted. The folder
  is then kept, because it is not empty.
- What is moved out of the selection on this device after the start is kept too,
  even if the move is not sent yet and no signed path shows it. This also holds
  during a run, until the request that deletes the item is sent
  ([`sync/purge_run.rs`](../../packages/core/crates/tearleads-engine/src/sync/purge_run.rs)).
  What was never sent is deleted without a request, so it can be moved out until
  the last answer of its run is in.
- What the user may no longer read or change is kept, and the rest is deleted.
- A document that is also in a folder outside the selection is only taken out of
  the selected one, and gets a new key that is wrapped for the folder it stays in.
  The client keeps it if the user may not write in that folder, or if that folder
  needs a new key first and the user cannot see to it. If the client went by an
  older head, it reads the document once more before it decides. If the other folder
  turns out to be gone, the document still stays this time, because the client has
  shown it there as well. The next deletion takes it.
- An answer that contradicts a signature, a lost connection, and a missing second
  factor still end the deletion, and the user hears of them.
- Each item is tried once. What a run kept is not tried again by the next one, so
  it cannot use up the requests of the items after it.
- A document or folder that is already gone when its turn comes is skipped. A
  document that was sent in the meantime is purged on the server as well.

[Principal](../glossary/principals.md#principal) dependencies use compact
[`policyEvidence` sources](../principals/projection-policy-evidence.md) and
signed directory payloads. A source is capped at the exact historical citation
and its first [signed directory
binding](../developer/principals/principal-directory-bindings.md), including the
required [Admins](../glossary/principals.md#organization-admins-group) head.
Every page checks the original purge path, organization, document and reader. A
reader authorized at purge time can recover after later revocation or deletion
of the group or container; later directory heads do not enlarge that terminal
grant.

The SDK authenticates each [history
page](../principals/principal-history-pages.md) using private local recovery
custody. `historicalProof` recovery retains evidence for checkpoint comparison
but defers that comparison until every purge artifact has authenticated.
Baseline recovery never advances trust. The complete terminal commit can admit
its exact bound sources; a newer cached prefix can prove ancestry but cannot
make the purge pin that newer head. Existing newer pins are preserved only with
a verified connection. When a local pin is newer, the SDK requests a bounded
ancestry connection through `resolveReference` with `preferLocalHistory: true`.
It first uses privately authenticated local history, including after current
membership is revoked. If that evidence was lost, the ordinary authorized page
endpoint can rebuild it. These connections never extend terminal grants or
advance pins. Without an available verified connection, deletion remains
pending.

Nested purge commits register their identity/database lifetime with the outer
SQLite transaction. The guard runs synchronously at COMMIT dispatch, including
when the outer transaction performs local teardown after proof verification.
Guard failure rolls back both trust records and document deletion and preserves
the cancellation error identity. Rolling back a nested savepoint also releases
its own guards while preserving the enclosing guards. Full snapshot helpers are
test utilities; production purge authorization and responses use bounded
principal selections.
