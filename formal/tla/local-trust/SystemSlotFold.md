# System slot fold after a root fold

[`SystemSlotFold.tla`](./SystemSlotFold.tla) models a device-first system
container, such as Contacts, made under a pre-auth root with its create
queued. Sign-in or a recovery-key restore folds that root into the account
root, which may already hold the same slot (#3290). The create must not reach
the server while a listing of the account root could still fold the local
copy, a create the server refuses for a taken slot must not be retried, and
the create must not wait forever when listings never complete.

| Model action or predicate | Production seam |
| --- | --- |
| `RootFold` / `HoldOnFold` / `held` | [`buildLocalRootDescendantReparents`](../../../packages/client-sdk/src/workflows/container-contents/remoteHydration/rootFold/descendantReparents.ts) sets `awaitParentListing` on a system-slot create re-homed onto the server root; [`updateReparentedDescendantContainers`](../../../packages/client-sdk/src/data/persistence/container-contents/containerStructuralRepair.ts) records a typed `awaitingParentListing` hold ([`transitionCreateIntentHold`](../../../packages/client-sdk/src/data/containers/shared/createIntentHoldMachine.ts)) on its create intent |
| `ListParent` / `listedAfterHold` | a held create asks once per runtime for its parent's listing ([`requestHoldListingOnce`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createIntentSlotHold.ts) via [`getOrCreateCreateIntentHoldListings`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createIntentHoldListings.ts)); a drained parent-lane listing applies the account's twin, [`reconcileLocalOnlySystemContainers`](../../../packages/client-sdk/src/workflows/container-contents/remoteHydration/reconciliation.ts) folds the local copy once the remote twin carries a verified creator role signed by the session user (deleting its intent; a foreign twin is refused and leaves the local copy parked after the 409), and [`markContainerParentLaneFetched`](../../../packages/client-sdk/src/workflows/container-contents/remoteHydration/lanes/laneFetchMarkers.ts) then records the lane's `checkedAt` |
| `Expire` / `HoldBound` / `expired` | [`systemSlotCreateGate`](../../../packages/client-sdk/src/data/containers/shared/createIntentHoldMachine.ts) posts once [`SYSTEM_SLOT_CREATE_HOLD_MS`](../../../packages/client-sdk/src/data/containers/shared/createIntentHoldMachine.ts) have passed since the hold; [`deferSystemSlotCreate`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createIntentSlotHold.ts) asks `requestSyncAfter` for a pass at that time |
| `MayPost` | `systemSlotCreateGate` posts only when the parent lane's `checkedAt` is newer than the hold, or the hold expired |
| `StartPass` / `EndPass` / `seenTaken` | [`syncPendingContainerCreateIntents`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createIntentSync.ts) lists the pending intents once and reruns that list in rounds while any create settles |
| `PassMayPost` / `ParkRefused` / `parked` | a final refusal returns parked, which [`settleCreateIntentResult`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createIntentSync.ts) takes out of the pass's remaining set, so a later round does not rerun the intent as the pass first listed it |
| `Post` / `TypedSlotConflict` / `taken` | the API maps `containers_org_system_slot_idx` to [`containerSystemSlotTaken`](../../../packages/api/src/workflows/containers/mutations/errors.ts), a 409 with `systemSlotTaken`; [`isContainerSystemSlotTakenFailure`](../../../packages/client-sdk/src/data/containers/shared/mutationFailures.ts) stops the plain fallback and stale-parent retry, and [`recordTakenSystemSlotCreate`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createIntentSlotHold.ts) records a typed `slotTaken` hold via `recordCreateIntentRevisionHold`, after which `systemSlotCreateGate` never posts it again |

The fold takes a local copy on the account container's slot wherever it
sits: under a pre-auth root that a root fold has yet to re-home, under a root
that no longer exists, or directly under the account's root. The last is a
first launch that registered: its root became the account's in place, so the
copy it made before sign-in has no organization yet although it already sits
beside the account's container. Leaving that copy out left a refused create
with nothing to fold it, and both containers in the tree for good.

Listings get no fairness, so `CreateSettles` holds only through the hold's
bound: a device whose listings never complete still posts once, and then
either commits the slot or learns it is taken. A taken slot settles when a
later listing folds the copy, which the model leaves to `ListParent`.

The model covers the queued pass, not a system container made while signed
in. That create is posted at once; if the slot is taken, the queued pass
posts it once more before it records the refusal, so that rare race posts
twice.

The configuration explores an account with and without the slot. Negative
controls drop the hold (`NoPostBeforeFoldingListing`), treat the refusal as
stale or keep a refused create in its pass (`AtMostOnePost`), and remove the
bound (`CreateSettles`). `EndPass` waits until the pass has nothing left to
try, which stands in for a sibling settling and rerunning the rest.
