# Keying Design: Signed Folder Deletion

Part of the [keying design](../keying-design.md).

**Status: implemented**
([#4202](https://github.com/a2f0/tearleads/issues/4202)). The client signs each
deletion of a folder, and the API accepts no other. It checks, keeps and serves
the signed event. A client that changes a group leaves a folder out only with a
valid proof, and drops its grant as [the table
below](#what-the-client-does-with-it) says. The rules were checked with the TLA+
model
[SignedContainerDeletion](../../formal/tla/container-keying/SignedContainerDeletion.md)
first.

## Why

Without a signature, only the server says whether a folder was deleted. A group
that gets a new key has to leave out every granted folder that is gone. So a
dishonest server alone could keep a live folder under the key that a removed
member has. It could also delete an empty folder although no admin asked for it.
And if nothing signed says that the folder is gone, its grant stays in the group's
signed policy for good, and every later key change asks for it again. What is left
of this is in the [security
boundaries](../security-guarantees/boundaries.md#deleting-a-folder-takes-an-admins-signature).

What this design does not improve: a server can also withhold the new state of a
group from a device, and that has the same effect.
[Transparency witnessing](./transparency-adr.md)
([#3771](https://github.com/a2f0/tearleads/issues/3771)) detects forked or
rolled-back views within its freshness bound once a tier trust manifest is
active, while pure withholding remains an availability failure.
The gain is that the server needs an admin's signature, that old grants go away,
and that folders and documents are deleted by the same kind of event.

## The Event

`container.delete` is a terminal [access
event](../glossary/access.md#access-event) on the container. It has no manifest
of its own, like `document.purge`.

```ts
type ContainerDeleteAccessEventBody = {
  eventType: "container.delete";
  authorizingContainerManifestHashes: string[];
};
```

- The path runs from the root folder to the deleted one. Its last hash is also
  the event's `previousManifestHash`, and the event names the folder itself as
  its object.
- The event's dependencies are exactly the hashes of that path.
- The signer must be an admin through that path, with every group read at the
  state that the path cites.
- A root folder and a folder with a system slot cannot be deleted. Both are part
  of the signed state, so the verifier refuses them too.

The verifier belongs in `tearleads-core`, next to the one for document purges.
The API calls it through `@tearleads/crypto`, and the client engine directly. It
sees one event and one path, and no history.

One more rule needs the history: no folder on the path may be at an older state
than one that a folder below it cites, be it as its parent or in the
dependencies of its own events. The API meets it by accepting only current
states. The client checks it with the code that does so for the path of a [live
folder](./verification.md).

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
states, and the policy evidence. The caller has to ask for it with
`includeDeletionProofs`, because a client that does not know the proof refuses an
answer with an unknown field. The planner of a key change asks this route
already, so the proof costs no further request.

Only the current admins of the organization may see it, and only if the last
state of the folder grants a group access. The API lets nobody else change a
group, so nobody else needs the proof. It must not depend on who could read the
folder when it was deleted: an admin who came later has to change the group as
well. They see the ids, grants and members of the folders on the path, but no
names and no keys. The grants of a folder and the policies of its groups only
change together, so no policy names a deleted folder whose last state names no
group.

The policy evidence is [that of a live
folder](../principals/projection-policy-evidence.md). It has the current
directory of the organization, and the history of each cited group up to the
last state that a directory names, also for a deleted group. It must not end at
the deletion, as the evidence for a document purge does. An admin's device may
have verified a newer state of such a group and lost the history since, for
example by restoring a backup. It has to refuse evidence that ends before that
state, and then nobody could change the group on this device any more. The pages
of these histories are read with the scope `organization`, which exists and
checks on every page that the caller is still a member.

Everybody else gets the plain answer of today, and so does an admin who signed in
without the second factor that the organization requires. The API refuses their
change of the group in any case.

## What The Client Does With It

A device that gives a group a new key asks for each granted folder. If one is
gone, the proof decides:

| The proof | The folder | Its grant |
| --- | --- | --- |
| Valid, and the signer is still an admin there as far as the device can tell | Left out | Dropped from the group's policy |
| Valid, but the device cannot tell, or knows that the signer has lost access since | Left out | Kept, and Sync Status names the folder as today |
| Missing, invalid, or for an older state of the folder than the device has verified | The change stops | Kept |

An invalid proof and one for an older state are recorded as a security incident.
One that is malformed or incomplete only stops the change, like a folder that the
server serves that way.

A valid proof also belongs where the group is. Its path lies in the group's
organization. If the device has no checkpoint of the root folder, the
organization's founder must have signed the root's first event, as for a live
folder that is new to the device.

The first row needs all of this:

- The signer is in the Members group of the organization as the current directory
  names it. Whoever was given the folder in person is still listed in its last
  state after they have left, because nobody can take them off a folder that is
  gone.
- The signer is an admin through the path with each of its groups read at the
  state that the current directory of the organization names, and not at the one
  that the path cites. The device has verified that directory to change the
  group. A group that it no longer names gives nobody access, although the last
  state of a deleted group still lists its members. So a signer who has left
  such a group since falls into the second row, also if no folder on the path
  has changed. That includes a group with a grant on the deleted folder itself.
  The current directory is the one before this change: if the change removes the
  signer from the group, they still count, and the grant goes.
- If the device has verified a newer state of a folder above the deleted one,
  the signer is still an admin there. A checkpoint holds only the hash of a
  state and not who has access. So the device reads the lowest of these folders
  once. The folders down to it must be where the proof has them, and the signer
  must be an admin through their states of now. If that folder is deleted as
  well, or this user may not read it, or the server does not show all of its
  signed history, the device cannot tell. Nobody could be removed from the group
  if that stopped the change.

That history must lead from each newer state back to the one that the proof
cites. If it leads to another state of the same folder, the server has shown two
histories. The proof is then invalid: the change stops, and the incident is
recorded. An honest server never has two.

**The second row is the important one.** A document purge in that position is
refused, because then a local copy merely stays. The same rule would lock the
group here. The person who deleted a folder leaves the organization later, and
no other proof for that folder can ever exist, so nobody could be removed from
the group again. The model shows this for the rule itself and for the simpler
one that the path must be current. An honest server is never refused with the
table above.

Four more rules:

- **People.** A signer whom the device has not met counts only if a verified
  state of the organization commits to their key, as for a [document
  purge](../sync/document-purge-verification.md#what-a-proof-has-to-follow-from).
- **Dropping a grant needs a new group key.** The verifiers already demand that.
  So a change that keeps the key, such as adding a member, keeps the grant as
  well. Somebody who is added to a group may join Members in the same change.
  Members keeps its grants then, even if it gets a new key: the change signs two
  policies, and only the one it is about is signed again without a grant.
- **Checkpoints.** Accepting a proof moves none, neither of the deleted folder
  nor of those above it. The model shows that the rules hold without it. The
  next change of the group asks for the proof again if the grant was kept.
- **A folder that comes back** gets a new key before anything is written there,
  and is reported. If the group has given up its grant, the folder still names the
  group, and the server refuses other changes of the group until an admin shares
  the folder with it again or takes the folder away from it. The change carries
  only the folder that it is about. So if several such folders of one group are
  back at once, the server refuses this for each of them, and an admin has to
  delete all but one again first. Only a dishonest server, or one that lost its
  latest data, shows such a folder again.

The check for folders that the server still serves inside a deleted one stays. A
signature shows that an admin wanted the folder gone, not that it was empty.

## What Remains Possible

- **A former admin together with the server** can sign a deletion with an old
  date. That works only on a device that has seen no state of the folder from
  after the revocation. If the device knows of the revocation, the user is told.
- **A current admin together with the server** can sign a deletion that the
  server does not carry out. That admin could give the key away as well.
- **A device that has never verified the folder** can be shown a made-up place
  for it. Its root must still be one that the organization's founder signed. So
  this takes the founder, or somebody who may create folders somewhere in the
  organization, together with the server. A folder that is still there has the
  same limit at first sight.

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
5. The client engine demands the proof in key changes, and then drops old grants.
   These are two pull requests. The first is the step that needs the reset. It
   updates TLP-06, the security boundary and the model's seams.

What a peer does with a tombstone does not change. It hides the folder, deletes
no local work, and shows the folder again after a verified read. A proof would
add nothing there.

The proof must fit into the engine's size limit in CI. Its path has the form of
a folder projection, so the engine should verify it with the code for those and
add only the event and the table above.
