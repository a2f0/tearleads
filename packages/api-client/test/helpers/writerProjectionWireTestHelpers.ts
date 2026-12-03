import {
  type ContainerWriterProjectionResponse,
  type DocumentWriterProjectionResponse,
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
  type HeldKekLevelDigest,
} from "@tearleads/validators/response";

export function encodeSingleContainerProjectionBatch(
  projection: ContainerWriterProjectionResponse,
  known?: ReadonlySet<string>,
  heldLevel?: HeldKekLevelDigest,
  heldDirectories?: ReadonlySet<string>,
) {
  const { policyEvidence, ...path } = projection;
  return encodeContainerWriterProjectionBatch({
    ...(heldDirectories === undefined ? {} : { heldDirectories }),
    ...(heldLevel === undefined ? {} : { heldLevel }),
    ...(known === undefined ? {} : { known }),
    policyEvidenceByOrganization: { [path.organizationId]: policyEvidence },
    results: [{ containerId: path.containerId, projection: path }],
  });
}

export function encodeSingleDocumentProjectionBatch(
  projection: DocumentWriterProjectionResponse,
  known?: ReadonlySet<string>,
  heldLevel?: HeldKekLevelDigest,
  heldDirectories?: ReadonlySet<string>,
) {
  const { policyEvidence, ...compact } = projection;
  const organizationId =
    compact.authorizingContainerPaths[0]?.organizationId ?? "organization-1";
  return encodeDocumentWriterProjectionBatch({
    ...(heldDirectories === undefined ? {} : { heldDirectories }),
    ...(heldLevel === undefined ? {} : { heldLevel }),
    ...(known === undefined ? {} : { known }),
    policyEvidenceByOrganization: { [organizationId]: policyEvidence },
    results: [
      {
        documentId: compact.documentId,
        organizationId,
        projection: compact,
      },
    ],
  });
}
