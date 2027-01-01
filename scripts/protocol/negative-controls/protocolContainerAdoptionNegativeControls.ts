import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const CONTAINER_ADOPTION_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/local-trust/ContainerCreateAdoption",
    `
    listing-adopts-container-create | VerifyContainerAdoption=FALSE | ContainerAdoptionHasVerifiedScope | A listing row must not settle a pending container create without its signed epoch-1 create (#2365 finding 26).
    owed-container-move-cites-created-parent | CiteVerifiedHead=FALSE | OwedMoveCitesCurrentParent | An owed move that cites the create's parent is stale once another writer moved the folder (#2420).
    owed-container-move-overwrites-queued-move | KeepQueuedMove=FALSE | OwedMoveCitesCurrentParent | Settling the create must not take over a move the user queued after the listing arrived, nor leave it citing a parent that never committed (#2420).
    refused-container-adoption-halts-lane | ParkForeignCreates=FALSE | liveness:SiblingEventuallySyncs | A refused adoption that is re-verified and rethrown on every pass stops the lane's other intents for good (#2420).
    pending-container-create-takes-writes | HoldPendingWrites=FALSE | NoWriteIntoUnadoptedFolder | A move or metadata edit replayed into a folder whose create is pending reaches a listed identity adoption has not verified, or has refused (#2420).
    adopted-container-create-drops-metadata-seed | KeepMetadataSeedOnAdoption=FALSE | AdoptedSeedIsCommitted | Adopting a container create whose response was lost must keep its metadata seed queued: the lost attempt may have been the plain fallback (#2585).
    deleted-container-create-never-crawls-parent | CrawlOnNotFound=FALSE | liveness:DeletedCreateEventuallySettles | Parking a 404 container_not_found create without requesting a parent-lane crawl leaves the create stuck unavailable forever (#3959).
    tombstoned-container-create-leaks-birth-seed | CleanBirthSeedOnTombstone=FALSE | liveness:DeletedCreateEventuallySettles | Settling a tombstoned container create without clearing its unedited birth metadata seed strands a permanent pending write (#3959).
    `,
  );
