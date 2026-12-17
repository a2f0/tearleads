# One system folder, two slot versions

[`SystemSlotVersions.tla`](./SystemSlotVersions.tla) models an account's
Contacts folder when its installs do not all derive the same slot for it. A
first launch derives the slot from the root signing key; once the account has
user encryption keys, every install derives it from the epoch-1 key, which a
paired install holds without the root key. The API keeps one folder per slot,
so it accepts a folder on each. An install must therefore learn what the
account holds before it makes or uploads the folder, a paired install must
wait for the name of a listed folder whose slot it cannot derive, and every
install must upload the current slot only, so that the API arbitrates between
installs that upload at the same moment.

| Model action or predicate | Production seam |
| --- | --- |
| `Derives` / `Recognised` | [`deriveUserSystemContainers`](../../../packages/app-domain/src/stores/systemContainers.ts) gives an install its current slot and, when it holds the root key, the earlier one; [`findUserSystemContainerNode`](../../../packages/app-domain/src/stores/explorer/ExplorerSystemContainers.ts) finds the folder by those slots, or by its name through `findLegacyPersonalContactsNode` on an install with no earlier slot |
| `List` / `Clear` / `ShowsNone` | [`resolveAccountSystemContainer`](../../../packages/app/src/providers/system-bootstrap/systemContainerBootstrap.ts) lists the account root's children and answers "unknown" when the listing did not complete or [`awaitsRootSystemFolderNames`](../../../packages/app-domain/src/stores/contactsSlotVersions.ts) finds a listed system folder with no name yet |
| `Create` | [`ensureSystemBootstrapContainer`](../../../packages/app/src/providers/system-bootstrap/systemContainerBootstrap.ts) creates a signed-in install's local copy only after that listing shows none; the provider holds its run while a name is pending |
| `Upload` | [`usePromoteLocalSystemContainers`](../../../packages/app/src/providers/system-bootstrap/promoteLocalSystemContainers.ts) uploads a local-only copy only when the listing still resolves to that copy. The API maps `containers_org_system_slot_idx` to a `409` with `systemSlotTaken` for a slot the account already holds, and the refused copy folds as in the [system slot fold model](./SystemSlotFold.md) |
| `UploadSlot` / `UploadCurrentSlot` | the upload names the current slot, `UserSystemContainer.systemSlot`. A copy made on the earlier slot is first moved there by [`reslotEngineLocalSystemContainer`](../../../packages/client-sdk/src/engine-workflows/containers/engineSystemContainerOps.ts) (exposed as `reslotLocalSystemContainer` by [`createEngineContainerStoreOperations`](../../../packages/client-sdk/src/engine-workflows/containers/engineContainerContentsOps.ts)), which keeps its id and documents and refuses a copy with a remote identity or a queued create; a copy that cannot move is not uploaded. The other callers that can queue a Contacts upload hold to the same rule: `ContactsProvider` no longer creates Contacts directly (leaving system bootstrap as the sole UI creator), [`assertSignedInEpoch1KeyAvailable`](../../../packages/app/src/providers/seed/engineSeedRunner.ts) and [`validate_online_epoch1_contacts_key`](../../../packages/core/crates/tearleads-engine/src/seed/container_metadata.rs) (called by [`ensure_contacts_container_online`](../../../packages/core/crates/tearleads-engine/src/seed/container_metadata.rs)) refuse signed-in browser and CLI seeding without an enrolled epoch-1 v2 slot, and Explorer's [`useUploadSelectedTrash`](../../../packages/app/src/providers/system-bootstrap/useUploadSelectedTrash.ts) uploads no Contacts |
| `Adopt` / `Drain` | the account's folder becomes the one in use, and [`planLocalContactsMigrations`](../../../packages/app/src/providers/system-bootstrap/migrateLocalLegacyContacts.ts) selects the copies on another slot. One made on the earlier slot beside a folder on the current slot is moved to that slot by `reslotLocalSystemContainer`, which folds it into the folder with its documents; any other, and one that cannot move, has its contacts moved by [`migrateLocalLegacyContactsContainer`](../../../packages/app/src/providers/system-bootstrap/migrateLocalLegacyContacts.ts). A copy on the folder's own slot folds as in the [system slot fold model](./SystemSlotFold.md) |
| `ConfirmListing` / `Unconfirmed` | `refreshRootLane` with `confirmRootChildListing` resolves true only when [`isRootListingConfirmedAfter`](../../../packages/client-sdk/src/engine-workflows/org/engineRootRefreshWorkflow.ts) and [`RootListingRefreshState`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_root_refresh.rs) advance `rootListingConfirmedGeneration` past the call's baseline: a failed request, a crawl of other lanes the call joined, and a root not yet in the tree all leave it behind. A listing that rejects is taken the same way. An unanswered listing is asked again after a pause of [`accountListingRetryDelayMs`](../../../packages/app/src/providers/system-bootstrap/systemContainerBootstrap.ts), which doubles up to one minute: the bootstrap run reports it as its [`SystemBootstrapRunOutcome`](../../../packages/app/src/providers/system-bootstrap/systemBootstrapRun.ts), and [`transitionSystemBootstrap`](../../../packages/app/src/providers/system-bootstrap/systemBootstrapMachine.ts) waits in its account pause state |
| `Name` | the folder's metadata document downloads, which sets `ContainerNode.metadataReady` |

`OneFolder` and `AccountFolderKept` hold for an account that starts with a
folder on either slot or with none, and `InstallsConverge` shows every install
ending in that folder with no copy of its own. Installs race freely: both may
list an account with no folder and upload before either sees the other's.
Because both upload the current slot, the second upload meets a slot the
account holds and folds. Negative controls upload without the listing
(`ListBeforeUpload`), decide before a listed folder has a name
(`WaitForNames`), take a listing call's return for a completed listing
(`ConfirmListing`), and upload a copy on the slot it was made on
(`UploadCurrentSlot`); each gives the account a second folder.

An account that already holds a folder on both slots, which the defects this
models produced, is outside the model: every install then uses the folder its
lookup prefers and no rule here merges the two. So is a device that queued an
earlier-slot upload before it ran this rule: its copy cannot move, and its
queued create is still sent.
