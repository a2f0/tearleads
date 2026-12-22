# Keying Design: Signed Folder Deletion

Part of the [keying design](../keying-design.md).

**Status: proposed, not implemented**
([#4202](https://github.com/a2f0/tearleads/issues/4202)). Today a folder is
deleted by an unsigned request, as
[TLP-06](../protocol-specification/tlp-06-delete-and-failure.md) describes. The
rules below were checked with the TLA+ model
[SignedContainerDeletion](../../formal/tla/container-keying/SignedContainerDeletion.md)
first.

## Why

Whether a folder was deleted is [only the server's
word](../security-guarantees/boundaries.md#a-deleted-folder-is-the-servers-word).
A group that gets a new key leaves out every granted folder that the server
reports as gone. So a dishonest server alone can keep a live folder under the
key that a removed member has. It can also delete an empty folder although no
admin asked for it. And since nothing signed says that the folder is gone, its
grant stays in the group's signed policy for good, and every later key change
asks for it again.

What this design does not improve: a server can also withhold the new state of a
group from a device, and that has the same effect. Only
[transparency](https://github.com/a2f0/tearleads/issues/3771) would show it.
The gain is that the server needs an admin's signature, that old grants go away,
and that folders and documents are deleted by the same kind of event.

## The Event

`container.delete` is a terminal [access
event](../glossary/access.md#access-event) on the container. It has no manifest
of its own, like `document.purge`.

```ts
type ContainerDeleteAccessEventBody = {
  eventType: "container.delete";
  containerManifestHash: string;
  authorizingContainerManifestHashes: string[];
};
```

- The path runs from the root folder to the deleted one and ends at
  `containerManifestHash`, which is also the event's `previousManifestHash`.
- The event's dependencies are exactly the hashes of that path.
- The signer must be an admin through that path, with every group read at the
  state that the path cites.
- A root folder and a folder with a system slot cannot be deleted. Both are part
  of the signed state, so the verifier refuses them too.
- The path must not cite an older state of a folder than the deleted folder's own
  state does.

The verifier belongs in `tearleads-core`, next to the one for document purges.
The API calls it through `@tearleads/crypto`, and the client engine directly.

## The API

`POST /containers/:containerId/delete` takes the signed event and replaces
`DELETE /containers/:containerId`. In the transaction of today it also checks
the signature, and that every state on the path is the current one. If not, it
answers `409 container_mutation_state_stale`, and the client reads the path and
signs again. The query parameter `requiredAncestorId` goes away, because the
signed path already says where the folder is.

The event goes into `access_events`, where the terminal events of documents are.
The signed states of a deleted folder are kept already. No table is added. The
unsigned tombstones stay what they are: a hint for the listing.

### Serving The Proof

`POST /containers/writer-projections/query` answers `container_not_found` for a
deleted folder. For a caller who may see the proof, that answer also carries it:
the event, the path, the signed history that connects the path with older
states, and the [policy evidence](../principals/projection-policy-evidence.md),
which a batch shares. The planner of a key change asks this route already, so the
proof costs no further request.

Two kinds of caller may see it:

- Those who could read the folder when it was deleted, as for a document purge.
- The current admins of the organization, if a group had a grant to the folder.
  They have to change that group's key, also if they came later. They see the
  ids, grants and members of the folders on the path, but no names and no keys.

Everybody else gets the plain answer of today.

## What The Client Does With It

A device that gives a group a new key asks for each granted folder. If one is
gone, the proof decides:

| The proof | The folder | Its grant |
| --- | --- | --- |
| Valid, and as far as the device knows the signer is still an admin there | Left out | Dropped from the group's policy |
| Valid, but the device knows that the signer has lost access since | Left out | Kept, and Sync Status names the folder as today |
| Missing, invalid, or for an older state of the folder than the device has verified | The change stops | Kept |

An invalid proof and one for an older state are recorded as a security incident.

**The second row is the important one.** A document purge in that position is
refused, because then a local copy merely stays. The same rule would lock the
group here. The person who deleted a folder leaves the organization later, and
no other proof for that folder can ever exist, so nobody could be removed from
the group again. The model shows this for the rule itself and for the simpler
one that the path must be current. An honest server is never refused with the
table above.

Three more rules:

- **People.** A signer whom the device has not met counts only if a verified
  state of the organization commits to their key, as for a [document
  purge](../sync/document-purge-verification.md#what-a-proof-has-to-follow-from).
- **Dropping a grant needs a new group key.** The verifiers already demand that.
  So a change that keeps the key, such as adding a member, keeps the grant as
  well.
- **A folder that comes back** gets a new key before anything is written there,
  and is reported, as today.

The check for folders that the server still serves inside a deleted one stays. A
signature shows that an admin wanted the folder gone, not that it was empty.

## What Remains Possible

- **A former admin together with the server** can sign a deletion with an old
  date. That works only on a device that has seen no state of the folder from
  after the revocation. If the device knows of the revocation, the user is told.
- **A current admin together with the server** can sign a deletion that the
  server does not carry out. That admin could give the key away as well.
- **A device that has never verified the folder or one above it** can be shown a
  made-up path that a member of the organization signed together with the server.
  A folder that is still there has the same limit at first sight.

## Folders Deleted Before

They have no proof, and none can be made honestly: whoever signed one now would
sign the server's word. A client that demands proofs could not change a group
with such a grant. So the client rule must not reach users before the data has
been reset, which this project does for incompatible changes. Until then the API
and the signing client can ship without harm.

## Steps

Each step is a pull request of its own and leaves `main` working.

1. This design and its model.
2. The event and its verifier in `tearleads-core`, its wrapper in
   `@tearleads/crypto`, and shared test vectors.
3. The API: the signed route beside the unsigned one, and the proof in the
   projection query.
4. The client engine signs deletions, and the unsigned route goes away.
5. The client engine demands the proof in key changes and drops old grants. This
   is the step that needs the reset. It updates TLP-06, the security boundary
   and the model's seams.

What a peer does with a tombstone does not change. It hides the folder, deletes
no local work, and shows the folder again after a verified read. A proof would
add nothing there.

The proof must fit into the engine's size limit in CI. Its path has the form of
a folder projection, so the engine should verify it with the code for those and
add only the event and the table above.
