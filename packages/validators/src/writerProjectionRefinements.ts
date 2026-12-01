import { organizationProvisioningContainerKeyringRefinement } from "./organizationProvisioningRefinements";

export const containerWriterProjectionPathKekCountRefinement = {
  description:
    "containerKeks must contain exactly one entry for every manifest in path",
  id: "response.container-writer-projection-path-kek-count",
} as const;

export const writerProjectionManifestBundlesRefinement = {
  description:
    "every cited manifest hash names one bundles entry, every bundles key equals its bundle's manifestHash, and every bundle is cited",
  id: "response.writer-projection-manifest-bundles",
} as const;

export const containerWriterProjectionQueryRequestUniqueIdsRefinement = {
  description: "containerIds must not repeat a container id",
  id: "request.container-writer-projection-query-unique-ids",
} as const;

export const documentWriterProjectionQueryRequestUniqueIdsRefinement = {
  description: "documentIds must not repeat a document id",
  id: "request.document-writer-projection-query-unique-ids",
} as const;

export const containerWriterProjectionQueryResponseUniqueIdsRefinement = {
  description: "results must not repeat a containerId",
  id: "response.container-writer-projection-query-unique-ids",
} as const;

export const documentWriterProjectionQueryResponseUniqueIdsRefinement = {
  description: "results must not repeat a documentId",
  id: "response.document-writer-projection-query-unique-ids",
} as const;

export const writerProjectionResponseRuntimeRefinements = [
  containerWriterProjectionPathKekCountRefinement,
  organizationProvisioningContainerKeyringRefinement,
  writerProjectionManifestBundlesRefinement,
] as const;

export const containerWriterProjectionQueryRuntimeRefinements = [
  containerWriterProjectionQueryRequestUniqueIdsRefinement,
  containerWriterProjectionQueryResponseUniqueIdsRefinement,
  ...writerProjectionResponseRuntimeRefinements,
] as const;

export const documentWriterProjectionQueryRuntimeRefinements = [
  documentWriterProjectionQueryRequestUniqueIdsRefinement,
  documentWriterProjectionQueryResponseUniqueIdsRefinement,
  ...writerProjectionResponseRuntimeRefinements,
] as const;
