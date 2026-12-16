import {
  type AuthoredManifestBundle,
  type LocallyAcknowledgedAccessManifestHead,
  locallyAcknowledgedAuthoredHead,
} from "../../../persistence/keyingCheckpoints/locallyAcknowledgedCheckpointPersistence";

/**
 * A matched document head, carrying its authored bundle for citation when
 * the acknowledgement's digest names exactly it.
 */
export async function locallyAcknowledgedDocumentHead(
  plan: AuthoredManifestBundle,
  bundleDigest: string,
): Promise<LocallyAcknowledgedAccessManifestHead> {
  return locallyAcknowledgedAuthoredHead(plan, bundleDigest);
}
