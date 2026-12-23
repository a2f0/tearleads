import { describeSchema } from "../jsonSchemaAnnotations";
import {
  KnownProjectionCitationsRequestSchema,
  QueryContainerWriterProjectionsRequestSchema,
  QueryDocumentWriterProjectionsRequestSchema,
} from "../request";
import {
  ContainerDeletionProofWireSchema,
  ContainerMetadataDocumentProjectionWireSchema,
  ContainerWriterProjectionBatchFailureSchema,
  DocumentWriterProjectionBatchFailureSchema,
  DocumentWriterProjectionBatchItemWireSchema,
  PublicContainerManifestPathWireResponseSchema,
  QueryContainerWriterProjectionsWireResponseSchema,
  QueryDocumentWriterProjectionsWireResponseSchema,
} from "../response";

describeSchema(
  KnownProjectionCitationsRequestSchema,
  "Verified digests the device already holds locally so the projection response can cite them without redelivering their bytes.",
  {
    directories:
      "Signed organization state hashes whose directory payloads the device holds.",
    kekLevels:
      "Domain-separated digests of container KEK wire levels the device holds.",
    manifests: "SHA-256 hashes of access-manifest bundles the device holds.",
  },
);

describeSchema(
  QueryContainerWriterProjectionsRequestSchema,
  "Batch request for up to 32 container writer projections, optionally including each container's bound metadata document projection.",
  {
    containerIds: "Unique container ids to resolve.",
    includeDeletionProofs:
      "Also return the proof of each deletion that the caller, as an organization admin, needs to change a group that the deleted container granted access.",
    includeMetadataDocument:
      "When true, resolves each readable container's verified metadata document projection in the same batch.",
    knownCitations: "Held digests omitted from the response.",
  },
);

describeSchema(
  ContainerWriterProjectionBatchFailureSchema,
  "Per-container access or consistency failure inside a batched writer-projection response.",
);

describeSchema(
  ContainerDeletionProofWireSchema,
  "The signed `container.delete` event of a deleted container, with the manifest path that it cites and the manifests that link that path to older states. Its organization's policy evidence is in `policyEvidenceByOrganization`.",
  {
    path: "The path that the event cites, root first, ending with the deleted container's last manifest.",
  },
);

describeSchema(
  ContainerMetadataDocumentProjectionWireSchema,
  "Compact metadata document writer projection sharing its container's keying path, bundle dictionary, and organization policy evidence.",
);

describeSchema(
  QueryContainerWriterProjectionsWireResponseSchema,
  "Batched container writer projections sharing one `bundles` dictionary and per-organization `policyEvidenceByOrganization`.",
  {
    bundles: "Signed manifest bundles keyed by manifest hash.",
    omittedBundles:
      "Cited hashes left out because `knownCitations` declared them held.",
    policyEvidenceByOrganization:
      "Public principal policy evidence keyed by organization id.",
    results: "Per-container projection or failure in request order.",
  },
);

describeSchema(
  QueryDocumentWriterProjectionsRequestSchema,
  "Batch request for up to 32 document writer projections.",
  {
    documentIds: "Unique document ids to resolve.",
    knownCitations: "Held digests omitted from the response.",
  },
);

describeSchema(
  DocumentWriterProjectionBatchFailureSchema,
  "Per-document access or consistency failure inside a batched writer-projection response.",
);

describeSchema(
  PublicContainerManifestPathWireResponseSchema,
  "Public current root-to-leaf signed manifest path for a co-linked container outside the caller's authorizing paths, carrying no secret KEKs, wraps, keyrings, or cleartext metadata.",
  {
    containerId: "Co-linked container id at the leaf of `path`.",
    containerKeyEpoch: "Current numeric KEK epoch of `containerId`.",
    path: "Root-to-leaf manifest hashes resolved from the batch's `bundles` dictionary.",
  },
);

describeSchema(
  DocumentWriterProjectionBatchItemWireSchema,
  "One document writer projection inside a batch, sharing the batch's `bundles` dictionary and per-organization policy evidence.",
  {
    linkedContainerPublicPaths:
      "Public current manifest paths for co-linked containers outside `authorizingContainerPaths`, used for ML-KEM-1024 content-key wrapping across access boundaries.",
  },
);

describeSchema(
  QueryDocumentWriterProjectionsWireResponseSchema,
  "Batched document writer projections sharing one `bundles` dictionary and per-organization `policyEvidenceByOrganization`.",
  {
    bundles: "Signed manifest bundles keyed by manifest hash.",
    omittedBundles:
      "Cited hashes left out because `knownCitations` declared them held.",
    policyEvidenceByOrganization:
      "Public principal policy evidence keyed by organization id.",
    results: "Per-document projection or failure in request order.",
  },
);
