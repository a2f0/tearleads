# One system folder, pre-enrollment to current slot

[`SystemSlotVersions.tla`](./SystemSlotVersions.tla) models an account's
Contacts folder across pre-enrollment first launch and enrolled installs. A
first launch before sign-in derives a local-only pre-enrollment slot from the
root signing key; once the account has user encryption keys, every install
derives the current slot from the epoch-1 key, which a paired install holds
without the root key. Every enrolled install uploads the current slot only
(upgrading any pre-enrollment copy in place), so the API arbitrates between
installs that race the account's first folder and never holds two Contacts
folders.

| Model action or predicate | Production seam |
| --- | --- |
| `Derives` / `Recognised` | [`deriveUserSystemContainers`](../../../packages/app-domain/src/stores/systemContainers.ts) gives an enrolled install its current v2 slot and, when it holds the root key, its pre-enrollment v1 slot; [`findUserSystemContainerNode`](../../../packages/app-domain/src/stores/explorer/ExplorerSystemContainers.ts) resolves the current slot first and falls back to a local pre-enrollment copy |
| `List` / `Clear` / `ShowsNone` | [`resolveAccountSystemContainer`](../../../packages/app/src/providers/system-bootstrap/systemContainerBootstrap.ts) lists the account root's children and answers "unknown" when the listing did not complete |
| `Create` | [`ensureSystemBootstrapContainer`](../../../packages/app/src/providers/system-bootstrap/systemContainerBootstrap.ts) creates a signed-in install's local copy only after that listing shows none |
| `Upload` | [`usePromoteLocalSystemContainers`](../../../packages/app/src/providers/system-bootstrap/promoteLocalSystemContainers.ts) uploads a local-only copy only when the listing still resolves to that copy. The API maps `containers_org_system_slot_idx` to a `409` with `systemSlotTaken` for a slot the account already holds, and the refused copy folds as in the [system slot fold model](./SystemSlotFold.md) |
| `UploadSlot` / `UploadCurrentSlot` | the upload names the current slot, `UserSystemContainer.systemSlot`. A local copy made on the pre-enrollment slot takes the current v2 slot in the same step that queues its upload: [`ensure_system_container`](../../../packages/core/crates/tearleads-engine/src/editing/held_documents.rs) gets its id, and [`LocalCopy.take_role`](../../../packages/core/crates/tearleads-engine/src/editing/local_copies.rs) keeps its id and documents. [`find_local_copy`](../../../packages/core/crates/tearleads-engine/src/editing/local_copies.rs) refuses a copy with a remote identity, and one with a queued create keeps the slot it has. The other callers that can queue a Contacts upload hold to the same rule: `ContactsProvider` no longer creates Contacts directly (leaving system bootstrap as the sole UI creator), [`assertSignedInEpoch1KeyAvailable`](../../../packages/app/src/providers/seed/engineSeedRunner.ts) and [`validate_online_epoch1_contacts_key`](../../../packages/core/crates/tearleads-engine/src/seed/container_metadata.rs) (called by [`ensure_contacts_container_online`](../../../packages/core/crates/tearleads-engine/src/seed/container_metadata.rs)) refuse signed-in browser and CLI seeding without an enrolled epoch-1 v2 slot, and Explorer's [`useUploadSelectedTrash`](../../../packages/app/src/providers/system-bootstrap/useUploadSelectedTrash.ts) uploads no Contacts |
| `Adopt` / `Drain` | the account's folder becomes the one in use, and [`planContactsFolds`](../../../packages/app/src/providers/system-bootstrap/foldSupersededContacts.ts) selects local-only pre-enrollment copies on another slot. [`LocalCopy.fold_into`](../../../packages/core/crates/tearleads-engine/src/editing/local_copies.rs) moves the documents of each into the folder and removes the copy in one step, once the folder has proven its role; until then the copy stays. A copy on the folder's own slot folds as in the [system slot fold model](./SystemSlotFold.md) |

`OneFolder` and `AccountFolderKept` hold whether the account starts empty or
with a current-slot folder, and `InstallsConverge` shows every install ending
in that folder with no local copy left behind. Installs race freely: both may
list an empty account and upload before either sees the other's. Because both
upload the current slot, the second upload meets a slot the account holds and
folds. The negative control (`UploadCurrentSlot = FALSE`) uploads a
pre-enrollment copy on the slot it was made on, giving the account a second
folder alongside another install's current-slot upload.
