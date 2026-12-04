export class ContentKeyEnvelopeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ContentKeyEnvelopeError";
  }
}

/** Where an envelope came from; a submission is held to the published shape. */
export type ContentKeyEnvelopeOrigin = "stored" | "submission";

/** The object an envelope wraps a content key for. */
export type ContentKeyEnvelopeKind = "Blob" | "Document";

/** What a content-key wrap is bound to: its object, key epoch and target. */
export interface ContentKeyWrapBinding {
  readonly kind: ContentKeyEnvelopeKind;
  /** The document id, or the blob id for an attachment key. */
  readonly objectId: string;
  readonly contentKeyEpoch: number;
  readonly containerId: string;
  readonly containerKeyEpochId: string;
}
