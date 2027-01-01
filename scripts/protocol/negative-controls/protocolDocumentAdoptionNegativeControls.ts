import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const DOCUMENT_ADOPTION_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/local-trust/authoring/DocumentCreateAdoption",
    `
    document-adoption-requires-current-placement | AdoptByBirth=FALSE | liveness:OwnCreateSettles | A retried create that adopts only a document still linked into exactly its target folder is refused on every pass once an honest peer moves, deletes or links the document (no-brick).
    document-adoption-refuses-stale-bundle | AcceptStaleBundle=FALSE | liveness:OwnCreateSettles | A retried create that refuses a content-key bundle a peer's folder rekey left stale waits for another device to heal it (no-brick).
    document-adoption-adopts-foreign-signer | CheckCreateSigner=FALSE | AdoptedCreateIsOwn | Reading the create's scope from its birth must not adopt a document another user created under the id this device derived.
    document-adoption-hides-refused-read | ReportRefusedRead=FALSE | UnreadableCreateIsReported | A retried create whose document moved out of its author's reach must record the lost access, or the queued create retries unseen on every pass.
    document-adoption-forgets-deferred-listing | KeepDeferredListing=FALSE | PlacementFollowsHead | Discovery cannot bind a pending create to a listed document and the lane's watermark passes it, so acknowledging that listing leaves the adopted record where the create put it once a peer moved the document; a create whose seed already committed publishes nothing to list it again.
    document-adoption-forgets-prior-create-target | RecordCreateTargets=FALSE | liveness:OwnCreateSettles | Without recording the folder an earlier POST /documents targeted, moving the still-unsent document locally makes the retry target only the new folder and refuse its own birth manifest on every pass.
    document-adoption-drops-own-local-move | ReplayLocalMove=FALSE | OwnMoveReachesServer | Adopting a create born in a prior target without queueing a placement move silently discards the user's local move and leaves the server holding the document in the old folder.
    document-adoption-drops-listing-on-parked-move | ReconcileParkedMove=FALSE | PlacementFollowsHead | When a listing was skipped while a placement move was pending and the move is later refused on a still-readable document, parking without reconciling from the verified head leaves the document stranded in the optimistic folder.
    document-adoption-does-not-park-foreign-create | ParkForeignCreate=FALSE | liveness:SiblingEventuallySyncs | Returning an error instead of parking a foreign document-create refusal fails the LocalIntents lane on every retry and blocks sibling local writes queued behind it.
    `,
  );
