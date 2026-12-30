import type {
  EngineDocumentVerifiedAttributionSpan,
  EngineVerifiedAccessEventAttribution,
} from "@tearleads/core/engine-wasm";
import type {
  ContainerAccessLevel,
  ContainerGrantSubjectType,
} from "@tearleads/crypto";
import type { OrganizationGroupSummary } from "../../organizations/readModel/types";

export type ContainerShareAccessLevel = ContainerAccessLevel;

interface ContainerInfoGrant {
  accessLevel: ContainerAccessLevel;
  subjectId: string;
  subjectType: ContainerGrantSubjectType;
}

export interface ContainerInfoGrantRow extends ContainerInfoGrant {
  inherited: boolean;
  sourceContainerId: string;
}

interface ContainerInfoSyncCursor {
  label: string;
  laneId: string;
  laneKind: string;
  savedAt: string | null;
  watermarkId: string | null;
  watermarkUpdatedAt: string | null;
}

export interface ContainerInfoPathEntry {
  containerId: string;
  containerKeyEpoch: number;
  containerKeyEpochId: string;
  directGrantCount: number;
  eventHash: string;
  keyEpochHash: string;
  keyTargetHash: string;
  manifestHash: string;
  manifestHistoryCount: number;
  parentContainerId: string | null;
  parentManifestHash: string | null;
  recipientTargetCount: number;
  referencedPrincipalCount: number;
  wrapCount: number;
}

interface ContainerInfoSecurityDetails {
  currentContainerKeyEpoch: number;
  currentContainerKeyEpochId: string;
  currentManifestHash: string;
  currentManifestHistoryCount: number;
  currentParentContainerKeyEpochId: string | null;
  currentReferencedPrincipalCount: number;
  path: ContainerInfoPathEntry[];
  pathLength: number;
}

interface ContainerInfoRemoteDetails {
  grantRows: ContainerInfoGrantRow[];
  grants: ContainerInfoGrant[];
  groups: OrganizationGroupSummary[];
  security?: ContainerInfoSecurityDetails;
  syncCursors: ContainerInfoSyncCursor[];
}

interface ContainerInfoLocalDetails {
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ContainerInfoAttributionContributor {
  readonly opCount: number;
  readonly writerKeyFingerprint: string;
  readonly writerUserId: string;
}

export interface ContainerInfoAttributionDetails {
  readonly accessEvents: ReadonlyArray<EngineVerifiedAccessEventAttribution>;
  readonly metadataContributors: ReadonlyArray<ContainerInfoAttributionContributor>;
  readonly metadataSpans: ReadonlyArray<EngineDocumentVerifiedAttributionSpan>;
}

/** What Get Info shows about a folder. */
export interface ContainerInfo {
  attribution?: ContainerInfoAttributionDetails | null | undefined;
  attributionUnavailable?: boolean | undefined;
  local: ContainerInfoLocalDetails;
  remoteInfo: ContainerInfoRemoteDetails | null;
}
