import type { NegativeControl } from "./protocolNegativeControlTypes";

const MODULE = "formal/tla/local-trust/authoring/DocumentCreateAdoption.tla";
const CONFIG = "formal/tla/local-trust/authoring/DocumentCreateAdoption.cfg";

export const DOCUMENT_ADOPTION_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  {
    id: "document-adoption-requires-current-placement",
    module: MODULE,
    config: CONFIG,
    constants: { AdoptByBirth: "FALSE" },
    expect: { kind: "liveness", name: "OwnCreateSettles" },
    why: "A retried create that adopts only a document still linked into exactly its target folder is refused on every pass once an honest peer moves, deletes or links the document (no-brick).",
  },
  {
    id: "document-adoption-refuses-stale-bundle",
    module: MODULE,
    config: CONFIG,
    constants: { AcceptStaleBundle: "FALSE" },
    expect: { kind: "liveness", name: "OwnCreateSettles" },
    why: "A retried create that refuses a content-key bundle a peer's folder rekey left stale waits for another device to heal it (no-brick).",
  },
  {
    id: "document-adoption-adopts-foreign-signer",
    module: MODULE,
    config: CONFIG,
    constants: { CheckCreateSigner: "FALSE" },
    expect: { kind: "invariant", name: "AdoptedCreateIsOwn" },
    why: "Reading the create's scope from its birth must not adopt a document another user created under the id this device derived.",
  },
  {
    id: "document-adoption-hides-refused-read",
    module: MODULE,
    config: CONFIG,
    constants: { ReportRefusedRead: "FALSE" },
    expect: { kind: "invariant", name: "UnreadableCreateIsReported" },
    why: "A retried create whose document moved out of its author's reach must record the lost access, or the queued create retries unseen on every pass.",
  },
  {
    id: "document-adoption-forgets-deferred-listing",
    module: MODULE,
    config: CONFIG,
    constants: { KeepDeferredListing: "FALSE" },
    expect: { kind: "invariant", name: "PlacementFollowsHead" },
    why: "Discovery cannot bind a pending create to a listed document and the lane's watermark passes it, so acknowledging that listing leaves the adopted record where the create put it once a peer moved the document; a create whose seed already committed publishes nothing to list it again.",
  },
  {
    id: "document-adoption-forgets-prior-create-target",
    module: MODULE,
    config: CONFIG,
    constants: { RecordCreateTargets: "FALSE" },
    expect: { kind: "liveness", name: "OwnCreateSettles" },
    why: "Without recording the folder an earlier POST /documents targeted, moving the still-unsent document locally makes the retry target only the new folder and refuse its own birth manifest on every pass.",
  },
  {
    id: "document-adoption-drops-own-local-move",
    module: MODULE,
    config: CONFIG,
    constants: { ReplayLocalMove: "FALSE" },
    expect: { kind: "invariant", name: "OwnMoveReachesServer" },
    why: "Adopting a create born in a prior target without queueing a placement move silently discards the user's local move and leaves the server holding the document in the old folder.",
  },
  {
    id: "document-adoption-drops-listing-on-parked-move",
    module: MODULE,
    config: CONFIG,
    constants: { ReconcileParkedMove: "FALSE" },
    expect: { kind: "invariant", name: "PlacementFollowsHead" },
    why: "When a listing was skipped while a placement move was pending and the move is later refused on a still-readable document, parking without reconciling from the verified head leaves the document stranded in the optimistic folder.",
  },
  {
    id: "document-adoption-does-not-park-foreign-create",
    module: MODULE,
    config: CONFIG,
    constants: { ParkForeignCreate: "FALSE" },
    expect: { kind: "liveness", name: "SiblingEventuallySyncs" },
    why: "Returning an error instead of parking a foreign document-create refusal fails the LocalIntents lane on every retry and blocks sibling local writes queued behind it.",
  },
];
