import type {
  DeriveBlobKekTargetsInput,
  DeriveDocumentKekTargetsInput,
} from "./contentKeyTargetTypes";

/*
 * What `@tearleads/core` reads of the verified values a content-key target
 * derivation is handed. Nothing here judges one. A value another verifier
 * accepted crosses as the fields the derivation reads of it, in a list, and
 * the core compares them as the TypeScript did.
 *
 * A value is read with `?.` so that one a caller did not fill in crosses as
 * `undefined`, where the core refuses it. A list that is no array crosses as
 * the value it is, and the core refuses that: nothing here makes a list of
 * what is none.
 */

/** Each item of a list as `read` writes it; a value that is no list as it is. */
function each<Item>(list: readonly Item[], read: (item: Item) => unknown) {
  return Array.isArray(list) ? Array.from(list, read) : list;
}

type Containers = Pick<
  DeriveDocumentKekTargetsInput,
  "containerKekStates" | "linkedContainerManifests"
>;

/**
 * The containers a document may be linked to: of each verified manifest its
 * container, organization, hash, and key epoch id, and of each verified key
 * state its container, the manifest it was verified at, and its key epoch's
 * id and number.
 */
function containerEvidence({
  containerKekStates,
  linkedContainerManifests,
}: Containers) {
  return {
    containerManifests: each(linkedContainerManifests, (manifest) => [
      manifest?.state?.containerId,
      manifest?.state?.organizationId,
      manifest?.manifestHash,
      manifest?.state?.containerKeyEpochId,
    ]),
    containerKekStates: each(containerKekStates, (kekState) => [
      kekState?.containerId,
      kekState?.accessManifestHash,
      kekState?.containerKeyEpochId,
      kekState?.containerKeyEpoch,
    ]),
  };
}

/**
 * The verified values `deriveDocumentKekTargets` is handed, as the core
 * reads them: the document's organization and the containers it is linked
 * to, and those containers.
 */
export function documentKekTargetEvidence(
  input: DeriveDocumentKekTargetsInput,
): unknown {
  const state = input?.documentManifest?.state;
  return {
    document: [state?.organizationId, state?.linkedContainerIds],
    ...containerEvidence(input),
  };
}

/**
 * The verified values `deriveBlobKekTargets` is handed, as the core reads
 * them. A binding crosses as what its projection says, what its body says,
 * and what its event signed, each a list in the order written here; a
 * document manifest as its document, organization, hash, and links.
 */
export function blobKekTargetEvidence(
  input: DeriveBlobKekTargetsInput,
): unknown {
  return {
    blobId: input?.blobId,
    bindings: each(input?.activeBindings, (binding) => {
      const body = binding?.body;
      const event = binding?.event?.event;
      return [
        [
          binding?.bindingId,
          binding?.blobId,
          binding?.documentId,
          binding?.slotId,
          binding?.documentManifestHash,
        ],
        [
          body?.bindingId,
          body?.blobId,
          body?.documentId,
          body?.slotId,
          body?.documentManifestHash,
        ],
        [
          event?.objectKind,
          event?.eventType,
          event?.objectId,
          event?.organizationId,
          event?.dependencyManifestHashes,
        ],
      ];
    }),
    documentManifests: each(input?.documentManifests, (manifest) => [
      manifest?.state?.documentId,
      manifest?.state?.organizationId,
      manifest?.manifestHash,
      manifest?.state?.linkedContainerIds,
    ]),
    ...containerEvidence(input),
  };
}
