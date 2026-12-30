# Device-first document links

Explorer creates [document links](../../sync/document-link-and-sync-protocol.md)
through the SDK's `linkDocumentToContainer`. The operation needs a local
database and a synced document identity; it does not wait for authentication,
signing keys, a server write, or a refresh.

The SDK commits the document summary, link projection, and structural intent in
one transaction. It then publishes a placement change and schedules background
sync. A failed local commit publishes nothing. The preferred
[container](../../glossary/access.md#container) and
[content key](../../glossary/keys.md#content-key) epoch stay unchanged.

Additional link targets live in `document_intent_link_targets`, keyed by the
revision of the document's placement intent in `local_intents`. Sharing that
revision gives additions the same protections as moves: stale discovery cannot
replace pending placement, and an older response cannot settle a newer action.
An explicit `document.link` discriminator distinguishes additive edits from
coalesced round-trip moves. Multiple additions coalesce. Ordinary moves retain
them. On replace moves (`replace_linked_containers = 1`, such as moving to
Trash), the Rust engine (`relink_document` in
[`packages/core`](../../../packages/core/)) preserves prior server-accepted
`unlink` rows and records retained server-accepted containers as `keep` so
local access derivation stays anchored to server-accepted links until
settlement
([`TLP-03-R15`](../../protocol-specification/tlp-03-container-access.md#root-membership-access-propagation-and-idsonly-discovery-tlp-03-r15)).
Unlink records a removal under a new revision. A partially successful replay
cannot resurrect the removed link. Replay reads the parent and its targets in
one serialized transaction.

A queued addition or removal that the user takes back is never just dropped,
because a request whose answer was lost may have been accepted. Each target says
what is known of the server and what the user wants:

| | Wanted | Not wanted |
| --- | --- | --- |
| **Not known to be on the server** | `link` | `undo` |
| **Known to be on the server** | `keep` | `unlink` |

Taking an addition back turns `link` into `undo`, and taking a removal back turns
`unlink` into `keep`. Replay settles both from a fresh read of the document's
head. It sends a request only if the head differs from what the user wants, so a
document moved into a shared folder and back while offline is never shared. Only
`keep` and `unlink` count for local access.

"Cancel" sends nothing at all. The document is shown where it was, the intent
stays queued with the hold `cancelled`, and one fresh read then shows the
document in the folders that its head names. If that read is refused, the intent
stays visible, and "Cancel" asks once more. Folder moves follow the same two
rules: a move back is queued like any other, with its source still the last
parent that the server is known to have accepted.

Replay uses current, verified [writer
projections](../../glossary/sync.md#writer-projection) to submit signed link
mutations. It adds only explicitly queued targets, preserves unrelated remote
links, and does not restore a preferred link removed by a peer. Additions do not
[rotate](../../glossary/keys.md#rotate) the content key; queued removals rotate
the content key with a signed predecessor bridge and sealed DEK keyring
([document rekey and write history](../../sync/document-rekey-and-audit-history.md)).
Network failures leave the durable intent available for retry. Permission
denials and vanished containers use the
[structural queue's recovery policy](../../sync/edge-cases.md).
Successful settlement clears the parent intent and its targets atomically with
the verified document state.

Document deletion and scoped remote reset remove the associated targets.
Container reassignment retargets pending additions. Container deletion or
revoked access prunes obsolete additions and rehomes the preferred container to
a surviving link. Queued removals remain until the [signed document
manifest](../../glossary/access.md#document-link-set-manifest) proves them
absent. Both paths change the revision so an in-flight response cannot overwrite
recovery. Intents without surviving work are removed; those without a surviving
destination remain unavailable until a new local action retargets them.

## What a folder listing can change

A listing of a folder's documents is not signed. It never changes a document's
folders, main folder, access level, [epoch](../../glossary/keys.md#epoch) or
hash. Only a verified signed [head](../../glossary/sync.md#head) does, through
`settle_document_by_verified_head`
([`held_placements_settle.rs`](../../../packages/core/crates/tearleads-engine/src/sync/placements/held_placements_settle.rs)).
The access level is then the highest that the user has in one of the signed
folders.

| The listing | What happens |
| --- | --- |
| Names the head that is verified and stored | Nothing, whatever folders or level the row claims |
| Names another head | The document owes a read, which survives a restart. Nothing moves until the head is verified |
| Names the document in a folder without a link, at the known head | Its head is read, and only that puts it there. A folder that the device lost took its links along, so this is how they return with it |
| Names a document new to the device | It is linked to the folder that lists it, and to no other, until its first read |
| Says that a document has left a folder (a tombstone) | The document is hidden in that folder and its head is read |
| Says so of a document that the device never read | It stays where it is until its first read, which decides |
| Says so of a document that the device does not have in that folder | Nothing |
| Lists the document in the folder again, no earlier than the tombstone | It is shown there again |

The listing's watermark advances in every case, and one document whose head
cannot be read holds back no other. A move that is still queued on this device
decides where the document is shown until the server has answered it. A listing
that concerns a refused move makes the document owe a read.

A head that is in memory, or was already on its way, can be older than the listing:

- **The listing names a newer head.** A sync does not use the one in memory.
- **A refused move is owed a read.** The same. That read settles the move even if
  the head has not changed.
- **A tombstone.** Only a head that was asked for after it decides about it. Each
  query notes in the heads that it brings which tombstones were there, so a sync
  that has a head knows them until its end, whatever happens to the memory. A
  head leaves the other tombstones as they are. A sync that sends an edit still
  goes on with the head in memory, and the lane below reads the next one. Any
  other sync reads the head again first.
- **A row for a folder without a link.** It names the head that is verified and
  stored, so a current head in memory decides about it.

### A document that a listing says is gone

A row in `container_document_tombstone_holds` hides the document in the one
folder. The link stays, and so does the user's right to edit. While another of
its folders shows the document, the main folder moves there. If none does, the
document is in [Recovery](../../sync/orphan-and-container-recovery.md) until its
head is known.

The sync lane `held:placements` reads the heads, up to 32 in one request, right
after the listing, also if the listing breaks off after the page that hid them.
Every other read of the head that began after the tombstone decides the same, for
example the one before a permanent deletion that then does not go ahead:

- **The head omits the folder.** The link goes, and the hold with it.
- **The head still names the folder.** The document is shown there again and
  stays visible, also if later reads fail. A signed head can lag the listing, so
  it is read again later.
- **The head is refused, invalid, older than the verified one or not in the
  answer.** The document stays hidden. The next read is due after 15 minutes, and
  the wait doubles each time, up to 16 hours.
- **No answer** (offline, a server error, a timeout). Nothing is counted, and the
  lane tries again like every other.

A tombstone for a document that was never read, or that has a refused move, waits
in the same table without hiding the document (`hidden = 0`). The read that the
document owes decides about it. If that read was on its way already, the lane reads
the head once more. A refused read does not end this: the tombstone stays for as
long as the first read or the refused move waits, also without a link to its
folder.

When the user moves a document out of Recovery, the move also takes it out of the
folders that hide it here, because its head may still name them. It is then in the
target alone. A folder that is only added leaves the others as they are, also the
hidden ones, whose tombstones wait until the change is settled. If the user takes
the change back, or the server refuses it, the document is where it was before,
and the lane reads the next head right after that. Only a folder that the user
chooses stops hiding the document at once.

A document that is listed in a folder without a link waits in the same table and
is read in the same way, with an empty `tombstoned_at`. Until the head names the
folder, it is neither shown there nor linked. Such a row hides no link: any
current head answers it, also the one of the device's own change. It replaces a
tombstone that is left from a link that is gone, for example with its folder.

After the eighth read that settles nothing, the device stops asking. It asks
again when a listing names the document, and when the user opens it while it is
hidden. Each start asks for what is due. "The server does not know this
document" is no proof of a deletion: only a
[verified purge](../../sync/document-purge-verification.md) is.

Whatever this device changes in the meantime wins over a head that was asked for
before: a head is compared with the
[checkpoint](../../glossary/sync.md#checkpoint) again when it is stored, and an
older one is ignored. That includes the head by which a refused move is put
back. A document that the user has deleted meanwhile gets no link and keeps no
hold.

The same holds for a link or unlink that this device sends. Once the server has
accepted it, the new head moves the checkpoint together with the folders
(`store_own_link_set` in
[`held_placements_settle.rs`](../../../packages/core/crates/tearleads-engine/src/sync/placements/held_placements_settle.rs)).
An older head from the server then cannot put the old folders back, and a listing
that names the new one asks for nothing. A read that was on its way meanwhile
asks once more and reports no rollback.

No write stores a folder that hides the document as its main folder. A sync that
stores one page and then fails would otherwise put it back there. Every write
goes through `first_folder_sql`
([`tombstone_holds.rs`](../../../packages/core/crates/tearleads-client/src/repos/tombstone_holds.rs)),
which takes a folder that still shows the document instead, or none. Only the
user's own move goes past it, since its holds hide nothing any longer. A save of
a document that is already on the server never moves it, whichever folder the
page still shows.

What this costs is in
[notes that leave a folder](../../sync/request-budgets/notes-that-leave-a-folder.md).

### What the user sees decides what they agree to

The hidden link is there for the head to confirm, and for the right to edit. It
says nothing about what the user wants, so these go by the folders that show the
document (`shown_links_sql`):

- **Permanent deletion.** Emptying the Trash or deleting a folder in it takes the
  documents that are shown there, each only if its signed head has it there as
  well. One that is hidden there stays in Recovery with its unsent edits, also if
  a tombstone hides it while the deletion runs. Before the request for it, that
  counts as kept; after it, the server has deleted the document.
- **A folder that only hides documents counts as empty.** Their heads may stay out
  of reach for good, so the user can still delete it. The server refuses that
  while a document is linked to the folder, and the folder is then reported as
  kept. If the folder goes, its links go, and the documents stay in Recovery.
- **What is typed, attached or taken back** may go to the readers of the folders
  that showed the document then. If the head turns out to name a hidden folder as
  well, the work waits until the user agrees
  ([held places](../../sync/edge-cases.md)).

Every other read of `document_container_projection` sees hidden links as well. A
test in `tearleads-sqlite` lists the files that read the table directly, so a new
one has to choose.

### Reading policies for a head

[Principal policy](../../glossary/principals.md#principal-policy-state) reads
needed for verification return the same 403 body for an unknown principal and an
unreadable one. Candidate container references are only search hints: an
anchored candidate never suppresses the bounded descendant scan, and a verified
[readable path](../../glossary/access.md#authorizing-container-path) must
justify the policy read. Stale-policy mutation replies carry at most 16 compact
readable principal heads (`principalHeads`). Container creation accepts
successive repair pages, with a maximum of 16 rounds and no retry for an
identical page.
