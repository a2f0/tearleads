import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type {
  ContainerDeleteResponse,
  ContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import type { DocumentCreateApi } from "../../../data/documents/shared/types";
import type { DocumentRecord } from "../../../data/persistence/documents/records";
import type { ContainerMutationServiceApi } from "../../containers";
import type { shareRemoteContainerWithGroup } from "../../organizations/groupShare";
import type { CurrentPrincipalPolicyReader } from "../../principals/currentPrincipalPolicyReader";
import type { PrincipalPolicyHistoryReader } from "../../principals/principalPolicyHistoryReader";
import type { createInitializedContainerMetadataDocument } from "../metadata/containerMetadataDocument";
import type { ContainerState } from "../remoteHydration/types";
import type { ContainerContentsWorkflowRuntime } from "../runtime";

export type ContainerWorkflowApi = ContainerMutationServiceApi &
  Parameters<typeof shareRemoteContainerWithGroup>[0]["apiClient"] &
  DocumentCreateApi &
  Partial<PrincipalPolicyHistoryReader> &
  CurrentPrincipalPolicyReader & {
    deleteContainerResult(
      containerId: string,
      options?: {
        expectedPaymentRequiredOrganizationId?: string;
        reportErrors?: boolean;
        requiredAncestorId?: string | undefined;
        stillCurrent?: (() => boolean) | undefined;
      },
    ): Promise<
      | { data: ContainerDeleteResponse; ok: true }
      | {
          ok: false;
          report: () => void;
          status: number | null;
        }
    >;
    primeContainerWriterProjection(
      containerId: string,
      projection: ContainerWriterProjectionResponse,
    ): void;
  };

export interface ContainerWorkflowRuntime
  extends Pick<
    ContainerContentsWorkflowRuntime,
    | "auth"
    | "crypto"
    | "infra"
    | "organizations"
    | "principalPolicies"
    | "resolveTrustedUserIdentity"
    | "state"
    | "util"
  > {
  readonly apiClient: ContainerWorkflowApi;
}

export interface CreatedRemoteContainerState {
  accessManifestHash: string;
  /**
   * The metadata seed the create committed, settled by the caller instead of
   * a first metadata sync. Absent when the create carried no seed or fell back
   * to a plain create.
   */
  metadataSeed?:
    | { readonly commitLsn: string | null; readonly updateId: string }
    | undefined;
  /** The slot this client signed into the create; never the server's echo. */
  systemSlot: ContainerSystemSlot | null;
  containerId: string;
  createdAt: string;
  metadataDocumentId: string;
  organizationId: string;
  /** A created container is a child; the acknowledgement echoed this parent. */
  parentId: string;
  persistedMetadataState: Pick<
    DocumentRecord,
    | "documentId"
    | "contentKeyBundle"
    | "documentKekTargets"
    | "documentManifestBundle"
  >;
  updatedAt: string;
}

export type ContainerMetadataDocumentState = Awaited<
  ReturnType<typeof createInitializedContainerMetadataDocument>
>["doc"];

export interface CreatedChildContainerState {
  containerState: ContainerState;
  initialUpdate: Uint8Array;
  shouldRequestSync: boolean;
}
