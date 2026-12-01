import {
  getContainerWriterProjectionOperation,
  getDocumentWriterProjectionOperation,
  operationRequestPath,
  queryContainerWriterProjectionsOperation,
  queryDocumentWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import {
  type ContainerKeyingPathResponse,
  type ContainerWriterProjectionResponse,
  type DecodedContainerWriterProjectionBatchItem,
  type DecodedDocumentWriterProjectionBatchItem,
  type DocumentWriterProjectionResponse,
  isContainerWriterProjectionResponse,
  isDocumentWriterProjectionResponse,
} from "@tearleads/validators/response";

// Validators run on the decoded projection: the transport resolves the wire's
// manifest-hash citations into bundles first (writerProjectionRequests).
// A writer projection is consumed by its leaf: callers wrap keys under
// whatever container or document the response describes. Binding the
// validator to the requested id makes a projection for any other object an
// invalid response, so a server cannot redirect a create, move, share, rekey,
// or content-key re-wrap onto an object it substituted. The top-level id is a
// mutable label, so the binding also covers the hash-committed manifest object
// id, the manifest state the SDK later verifies, and the nested KEK and
// content-key bundle ids a relabeled projection would still carry.
function manifestDescribes(
  bundle: { manifest: Record<string, unknown>; state: Record<string, unknown> },
  stateKey: "containerId" | "documentId",
  id: string,
): boolean {
  return (
    Reflect.get(bundle.manifest, "objectId") === id &&
    Reflect.get(bundle.state, stateKey) === id
  );
}

function containerProjectionDescribes(
  projection: ContainerKeyingPathResponse,
  containerId: string,
): boolean {
  const leaf = projection.path.at(-1);
  const leafKek = projection.containerKeks.at(-1);
  return (
    projection.containerId === containerId &&
    leaf !== undefined &&
    leafKek !== undefined &&
    manifestDescribes(leaf, "containerId", containerId) &&
    leafKek.containerId === containerId &&
    Reflect.get(leafKek.keyEpoch, "containerId") === containerId &&
    (leafKek.keyring === null || leafKek.keyring.containerId === containerId)
  );
}

export const containerWriterProjection = {
  isResponseFor(containerId: string) {
    return (value: unknown): value is ContainerWriterProjectionResponse =>
      isContainerWriterProjectionResponse(value) &&
      containerProjectionDescribes(value, containerId);
  },
  method: getContainerWriterProjectionOperation.method,
  path(containerId: string) {
    return operationRequestPath(getContainerWriterProjectionOperation, {
      containerId,
    });
  },
};

export const documentWriterProjection = {
  // The authorizing container paths carry no requested id, but each must at
  // least describe the container it labels itself with, so a substituted
  // path cannot smuggle another container's leaf under a relabeled id.
  isResponseFor(documentId: string) {
    return (value: unknown): value is DocumentWriterProjectionResponse =>
      isDocumentWriterProjectionResponse(value) &&
      value.documentId === documentId &&
      manifestDescribes(value.documentManifest, "documentId", documentId) &&
      value.documentKekTargets.documentId === documentId &&
      value.contentKeyBundle.documentId === documentId &&
      value.authorizingContainerPaths.every((projection) =>
        containerProjectionDescribes(projection, projection.containerId),
      );
  },
  method: getDocumentWriterProjectionOperation.method,
  path(documentId: string) {
    return operationRequestPath(getDocumentWriterProjectionOperation, {
      documentId,
    });
  },
};

function isValidMetadataDocumentProjection(meta: unknown): boolean {
  if (meta === undefined) return true;
  if (typeof meta !== "object" || meta === null) return false;
  const metaId = Reflect.get(meta, "documentId");
  return (
    typeof metaId === "string" &&
    documentWriterProjection.isResponseFor(metaId)(meta)
  );
}

function isContainerBatchItemFor(
  item: unknown,
  expectedId: string | undefined,
): item is DecodedContainerWriterProjectionBatchItem {
  if (
    typeof item !== "object" ||
    item === null ||
    expectedId === undefined ||
    Reflect.get(item, "containerId") !== expectedId
  ) {
    return false;
  }
  if ("failure" in item) return true;
  return (
    containerWriterProjection.isResponseFor(expectedId)(
      Reflect.get(item, "projection"),
    ) &&
    isValidMetadataDocumentProjection(Reflect.get(item, "metadataDocument"))
  );
}

export const containerWriterProjectionsBatch = {
  isResponseFor(containerIds: readonly string[]) {
    return (
      value: unknown,
    ): value is readonly DecodedContainerWriterProjectionBatchItem[] =>
      Array.isArray(value) &&
      value.length === containerIds.length &&
      value.every((item, index) =>
        isContainerBatchItemFor(item, containerIds[index]),
      );
  },
  method: queryContainerWriterProjectionsOperation.method,
  path: operationRequestPath(queryContainerWriterProjectionsOperation, {}),
};

export const documentWriterProjectionsBatch = {
  isResponseFor(documentIds: readonly string[]) {
    return (
      value: unknown,
    ): value is readonly DecodedDocumentWriterProjectionBatchItem[] => {
      if (!Array.isArray(value) || value.length !== documentIds.length) {
        return false;
      }
      return value.every((item, index) => {
        const expectedId = documentIds[index];
        if (
          typeof item !== "object" ||
          item === null ||
          expectedId === undefined ||
          Reflect.get(item, "documentId") !== expectedId
        ) {
          return false;
        }
        if ("failure" in item) return true;
        const projection = Reflect.get(item, "projection");
        return documentWriterProjection.isResponseFor(expectedId)(projection);
      });
    };
  },
  method: queryDocumentWriterProjectionsOperation.method,
  path: operationRequestPath(queryDocumentWriterProjectionsOperation, {}),
};
