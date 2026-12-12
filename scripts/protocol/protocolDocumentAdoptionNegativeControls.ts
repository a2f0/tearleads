import type { NegativeControl } from "./protocolNegativeControlTypes";

const MODULE = "formal/tla/local-trust/DocumentCreateAdoption.tla";
const CONFIG = "formal/tla/local-trust/DocumentCreateAdoption.cfg";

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
    id: "document-adoption-drops-seed-before-listing",
    module: MODULE,
    config: CONFIG,
    constants: { KeepSeedOnAdoption: "FALSE" },
    expect: { kind: "invariant", name: "PlacementFollowsHead" },
    why: "Discovery leaves a pending create alone and its watermark passes the document, so only the adopted record's queued update, by committing, has the lanes list it again and place it where a peer moved it.",
  },
];
