import type { TestUser } from "@tearleads/test-utils";
import type { DocumentCreateRequest } from "@tearleads/validators/request";
import type { CreatedDocumentFixture } from "../documentAcknowledgementFixture";
import { createSignedDocumentSyncRequest } from "../documentUpdateRequests";
import {
  createDocumentRequest,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";

/** A create whose seed is a signed update holding the new document's content. */
export async function createSeededDocumentRequest(input: {
  readonly contentKeyCommitment?: string;
  /** Reuses an existing create request (e.g. to retry the same document ID and event). */
  readonly create?: DocumentCreateRequest;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  /** Signs the seed's update against these targets instead of the create's. */
  readonly signedTargetHash?: string;
}): Promise<{
  readonly documentId: string;
  readonly request: DocumentCreateRequest;
  readonly updateId: string;
}> {
  const create =
    input.create ??
    (await createDocumentRequest({
      owner: input.owner,
      root: input.root,
    }));
  const documentId = String(Reflect.get(create.event, "objectId"));
  // The seed is signed against the create's own manifest and key bundle.
  const planned = {
    accessManifest: { state: create.event },
    contentKeyBundle: create.contentKeyBundle,
    id: documentId,
  } as unknown as CreatedDocumentFixture;
  const { request: seed, updateId } = await createSignedDocumentSyncRequest({
    ...(input.contentKeyCommitment === undefined
      ? {}
      : { contentKeyCommitment: input.contentKeyCommitment }),
    created: planned,
    owner: input.owner,
    root: input.root,
    ...(input.signedTargetHash === undefined
      ? {}
      : {
          contentKeyBundle: {
            ...planned.contentKeyBundle,
            targetHash: input.signedTargetHash,
          },
        }),
  });
  const [update] = seed.outgoingUpdates;
  if (!update) throw new Error("Expected a seed update");
  return {
    documentId,
    request: { ...create, initialSync: { outgoingUpdates: [update] } },
    updateId,
  };
}

export function buildMalformedContentKeyEnvelopes<
  T extends {
    readonly wrappedKey: string;
    readonly wrappingMetadata: Record<string, unknown>;
  },
>(
  kind: "Blob" | "Document",
  target: T,
): ReadonlyArray<{ readonly envelope: T; readonly expected: string }> {
  return [
    {
      envelope: { ...target, wrappingMetadata: { suite: "test-wrap" } },
      expected: `${kind} content-key target metadata must contain exactly`,
    },
    {
      envelope: {
        ...target,
        wrappingMetadata: { ...target.wrappingMetadata, suite: "test-wrap" },
      },
      expected: `${kind} content-key target uses an unknown suite`,
    },
    {
      envelope: {
        ...target,
        wrappingMetadata: { ...target.wrappingMetadata, kemCipherText: "AA==" },
      },
      expected: `${kind} content-key target KEM ciphertext has an invalid encoded length`,
    },
    {
      envelope: { ...target, wrappedKey: "AA==" },
      expected: `${kind} content-key target wrapped key has an invalid encoded length`,
    },
    {
      envelope: { ...target, wrappedKey: `${target.wrappedKey}\n` },
      expected: `${kind} content-key target wrapped key has an invalid encoded length`,
    },
  ];
}
