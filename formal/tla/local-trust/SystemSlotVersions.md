# One system folder, two slot versions

[`SystemSlotVersions.tla`](./SystemSlotVersions.tla) models an account's
Contacts folder when its installs do not all derive the same slot for it. A
first launch derives the slot from the root signing key; once the account has
user encryption keys, every install derives it from the epoch-1 key, which a
paired install holds without the root key. The API keeps one folder per slot,
so it accepts a folder on each. An install must therefore learn what the
account holds before it makes or uploads the folder, and a paired install must
wait for the name of a listed folder whose slot it cannot derive.

| Model action or predicate | Production seam |
| --- | --- |
| `Derives` / `Recognised` | [`deriveUserSystemContainers`](../../../packages/app-domain/src/stores/systemContainers.ts) gives an install its current slot and, when it holds the root key, the earlier one; [`findUserSystemContainerNode`](../../../packages/app-domain/src/stores/explorer/ExplorerSystemContainers.ts) finds the folder by those slots, or by its name through `findLegacyPersonalContactsNode` on an install with no earlier slot |
| `List` / `Clear` / `ShowsNone` | [`resolveAccountSystemContainer`](../../../packages/app/src/providers/system-bootstrap/systemContainerBootstrap.ts) lists the account root's children and answers "unknown" when the listing did not complete or [`awaitsRootSystemFolderNames`](../../../packages/app-domain/src/stores/contactsSlotVersions.ts) finds a listed system folder with no name yet |
| `Create` | [`ensureSystemBootstrapContainer`](../../../packages/app/src/providers/system-bootstrap/systemContainerBootstrap.ts) creates a signed-in install's local copy only after that listing shows none; the provider holds its run while a name is pending |
| `Upload` | [`usePromoteLocalSystemContainers`](../../../packages/app/src/providers/system-bootstrap/promoteLocalSystemContainers.ts) uploads a local-only copy only when the listing still resolves to that copy |
| `Adopt` / `Drain` | the account's folder becomes the one in use, and [`planLocalContactsMigrations`](../../../packages/app/src/providers/system-bootstrap/migrateLocalLegacyContacts.ts) selects the copies on another slot whose contacts [`migrateLocalLegacyContactsContainer`](../../../packages/app/src/providers/system-bootstrap/migrateLocalLegacyContacts.ts) moves into it; a copy on the folder's own slot folds as in the [system slot fold model](./SystemSlotFold.md) |
| `ConfirmListing` / `Unconfirmed` | `refreshRootLane` with `confirmRootChildListing` resolves true only when [`confirmRootChildListing`](../../../packages/client-sdk/src/stores/container-contents/hydration/remoteHydrationRefresh.ts) finds the root child lane's check marker newer than the call: a failed request, a crawl of other lanes the call joined, and a root not yet in the tree all leave it behind. An unanswered listing is asked again after [`ACCOUNT_LISTING_RETRY_MS`](../../../packages/app/src/providers/system-bootstrap/systemContainerBootstrap.ts) |
| `Name` | the folder's metadata document downloads, which sets `ContainerNode.metadataReady` |

`OneFolder` and `AccountFolderKept` hold for an account that starts with a
folder on either slot or with none, and `InstallsConverge` shows every install
ending in that folder with no copy of its own. Negative controls upload without
the listing (`ListBeforeUpload`), decide before a listed folder has a name
(`WaitForNames`), and take a listing call's return for a completed listing
(`ConfirmListing`); each gives the account a second folder.

An account that already holds a folder on both slots, which the defect this
models produced, is outside the model: every install then uses the folder its
lookup prefers and no rule here merges the two.

The model assumes two installs do not race the account's first folder
(`RaceFirstFolder = FALSE`): no install lists while another is between its own
listing and its upload. The API cannot arbitrate that race, because the two
installs upload different slots. Setting the constant to `TRUE` is the fourth
negative control, and it shows the split. It needs both installs to list an
account with no Contacts within the moment one of them takes to upload, which
a first launch does seconds after it registers. Closing it means uploading
only the current slot, so the API's slot index decides.
