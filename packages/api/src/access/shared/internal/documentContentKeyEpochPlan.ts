import { DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE } from "@tearleads/validators/response";
import { MAX_DOCUMENT_CONTENT_KEY_EPOCH } from "@tearleads/validators/util";
import { DocumentContentKeyBundleError } from "./documentContentKeyTargets";

/**
 * How a submitted document content-key epoch relates to the latest stored
 * one. `first`: nothing is stored yet (must open epoch 1). `carry`: the same
 * epoch, whose stored targets the current KEK targets can still carry, so the
 * submission may add targets to it. `rotate`: the exact next consecutive epoch
 * (`latest + 1`). Older epochs, skipped epochs, epochs past the lifetime cap,
 * or same-epoch carries after target key material changed are refused here.
 */
export type DocumentContentKeyEpochPlan =
  | { readonly kind: "first" }
  | { readonly kind: "carry" }
  | { readonly kind: "rotate" };

export function planDocumentContentKeyEpoch(input: {
  readonly contentKeyEpoch: number;
  /**
   * When true (`document.link`), refuse advancing the epoch while the stored
   * bundle's targets are still current — preventing epoch-burn on healthy
   * links while allowing stale-bundle heals after target KEK rotation.
   */
  readonly forbidRotationWhenTargetsCurrent?: boolean | undefined;
  readonly latestContentKeyEpoch: number | null;
  readonly latestTargetsStillCurrent: () => boolean;
}): DocumentContentKeyEpochPlan {
  if (input.contentKeyEpoch > MAX_DOCUMENT_CONTENT_KEY_EPOCH) {
    throw new DocumentContentKeyBundleError(
      `Document content key epoch exceeds MAX_DOCUMENT_CONTENT_KEY_EPOCH (${MAX_DOCUMENT_CONTENT_KEY_EPOCH})`,
      400,
    );
  }
  const latest = input.latestContentKeyEpoch;
  if (latest === null) {
    if (input.contentKeyEpoch !== 1) {
      throw new DocumentContentKeyBundleError(
        "Document initial content key epoch must be 1",
        400,
      );
    }
    return { kind: "first" };
  }
  if (input.contentKeyEpoch < latest) {
    throw new DocumentContentKeyBundleError(
      "Document content key epoch is stale",
      409,
    );
  }
  if (input.contentKeyEpoch > latest) {
    if (input.contentKeyEpoch !== latest + 1) {
      throw new DocumentContentKeyBundleError(
        "Document content key epoch must advance by 1",
        400,
        DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
      );
    }
    if (
      input.forbidRotationWhenTargetsCurrent &&
      input.latestTargetsStillCurrent()
    ) {
      throw new DocumentContentKeyBundleError(
        "Document link cannot rotate the content key",
        409,
      );
    }
    return { kind: "rotate" };
  }
  if (!input.latestTargetsStillCurrent()) {
    throw new DocumentContentKeyBundleError(
      "Document content key epoch must rotate after target key material changes",
      409,
    );
  }
  return { kind: "carry" };
}
