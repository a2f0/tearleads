import type {
  ContainerSummary,
  ContainerWriterProjectionResponse,
  DocumentWriterProjectionResponse,
  ReferencedPrincipalStateResponse,
} from "@tearleads/validators/response";
import type {
  ContainerDocumentRecord,
  ContainerRecord,
} from "../containerPersistence";
import type { createContainerMetadataDocument } from "../metadata/containerMetadataDocument";

export type ContainerMetadataDocumentState = Awaited<
  ReturnType<typeof createContainerMetadataDocument>
>;
export type RemoteContainer = Pick<
  ContainerSummary,
  | "createdAt"
  | "effectiveAccessLevel"
  | "systemSlot"
  | "id"
  | "metadataAccessEpoch"
  | "metadataAccessStateHash"
  | "metadataDocumentId"
  | "metadataReferencedPrincipals"
  | "metadataUpdateCount"
  | "organizationId"
  | "parentId"
  | "updatedAt"
>;

export interface ContainerState {
  containerWriterProjection?:
    | ContainerWriterProjectionResponse
    | null
    | undefined;
  /**
   * Bumped whenever a realtime hint or a pull drops this container's cached writer
   * projections (container and metadata document alike); an operation that
   * fetched or carried a projection installs it only if this is unchanged
   * since it started, so a pre-hint answer never lands after the hint.
   */
  writerProjectionGeneration?: number | undefined;
  metadataReferencedPrincipals?:
    | readonly ReferencedPrincipalStateResponse[]
    | undefined;
  container: ContainerRecord;
  doc: ContainerMetadataDocumentState;
  metadataWriterProjection?:
    | DocumentWriterProjectionResponse
    | null
    | undefined;
  /** Durable pull progress mirrored from the metadata document record. */
  pullContinuation?: ContainerDocumentRecord["pullContinuation"] | undefined;
  record: ContainerDocumentRecord;
}
