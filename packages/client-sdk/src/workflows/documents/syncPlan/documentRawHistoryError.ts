/** A raw recovery cannot reconstruct history without this retained epoch. */
export class DocumentRawHistoryUnavailableError extends Error {
  readonly code = "document_raw_history_epoch_unavailable";

  constructor(
    readonly contentKeyEpoch: number,
    cause: unknown,
  ) {
    super(
      `Document raw-history recovery cannot decrypt content-key epoch ${contentKeyEpoch}`,
      { cause },
    );
    this.name = "DocumentRawHistoryUnavailableError";
  }
}
