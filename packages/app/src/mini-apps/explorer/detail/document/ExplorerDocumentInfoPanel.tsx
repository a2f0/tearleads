import {
  type ContainerNode,
  DEFAULT_DOCUMENT_KIND,
  type DocumentInfo,
  type DocumentSummary,
} from "@tearleads/client-sdk";
import { useEffect, useId, useMemo, useState } from "react";
import type { ThemedIcon } from "../../../../components/icons/iconGlyph";
import {
  MiniAppPanel,
  MiniAppStatus,
  type MiniAppTabDescriptor,
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../../../components/mini-app/MiniAppLayout";
import type { DocumentAvatarSource } from "../../../../document-types/shared/avatar/documentAvatarSource";
import type { ExplorerDocumentAttributionRangesLoader } from "../../../../stores/explorer/documentInfo";
import type { SetExplorerDocumentIcon } from "../../../../stores/explorer/useSetExplorerDocumentIcon";
import type { ExplorerAttributionProfileHydrationRequester } from "../../hooks/explorerAttributionReadModel";
import { EXPLORER_LABELS } from "../../labels";
import { canWriteDocumentSummary } from "../../model/containerRules";
import { getDocumentLinkedContainerIds } from "../../model/targetOptions";
import type { ExplorerAttributionUserLabelResolver } from "../attributionDisplay";
import { compactId } from "../compactId";
import {
  ExplorerDocumentInfoHeaderVisual,
  ExplorerIconTab,
} from "../ExplorerIconTab";
import { ExplorerInfoHeader } from "../ExplorerInfoHeader";
import { ExplorerDocumentInfoAttachmentsSection } from "./ExplorerDocumentInfoAttachmentsSection";
import {
  ExplorerDocumentInfoAuthorizingContainersSection,
  ExplorerDocumentInfoLinksStatus,
} from "./ExplorerDocumentInfoContainersSection";
import { ExplorerDocumentInfoEditRangesSection } from "./ExplorerDocumentInfoEditRangesSection";
import {
  ExplorerDocumentInfoBlameSection,
  ExplorerDocumentInfoCharacterBlameSection,
  ExplorerDocumentInfoContributorsSection,
  ExplorerDocumentInfoFieldBlameSection,
  ExplorerDocumentInfoGeneralSection,
} from "./ExplorerDocumentInfoGeneralSections";
import { ExplorerDocumentInfoSecurityTab } from "./ExplorerDocumentInfoSecuritySections";
import { ExplorerLinkedContainerSection } from "./ExplorerLinkedContainers";
import type { OpenBlobBrowserRoute } from "./explorerDocumentInfoAttachmentRows";
import { useExplorerDocumentInfo } from "./useExplorerDocumentInfo";
import { useExplorerDocumentInfoIcon } from "./useExplorerDocumentInfoIcon";
import { useExplorerDocumentSummary } from "./useExplorerDocumentSummary";

type DocumentInfoTabId =
  | "general"
  | "icon"
  | "attribution"
  | "links"
  | "blobs"
  | "security";

const DOCUMENT_INFO_TABS: ReadonlyArray<
  MiniAppTabDescriptor<DocumentInfoTabId>
> = [
  { id: "general", label: EXPLORER_LABELS.documentInfoGeneralTab },
  { id: "icon", label: EXPLORER_LABELS.documentInfoIconTab },
  { id: "attribution", label: EXPLORER_LABELS.documentInfoAttributionTab },
  { id: "links", label: EXPLORER_LABELS.documentInfoLinksTab },
  { id: "blobs", label: EXPLORER_LABELS.documentInfoBlobsTab },
  { id: "security", label: EXPLORER_LABELS.documentInfoSecurityTab },
];

interface Props {
  activateLinkedContainer: (
    documentId: string,
    targetContainerId: string,
  ) => Promise<DocumentSummary | null>;
  canActivateLinkedContainer: boolean;
  canMutateDocumentLinks: boolean;
  containerId: string;
  documentAvatarSource?: DocumentAvatarSource | null | undefined;
  documentTitle: string | undefined;
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  fallbackDocumentSummary: DocumentSummary | null;
  isContainerReadOnly?: ((containerId: string | null) => boolean) | undefined;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
  loadDocumentAttributionRanges: ExplorerDocumentAttributionRangesLoader;
  loadDocumentInfo: (localId: string) => Promise<DocumentInfo>;
  loadDocumentSummary: (localId: string) => Promise<DocumentSummary | null>;
  localId: string;
  logError: (message: string | Error, cause?: unknown) => void;
  nodes: ReadonlyArray<ContainerNode>;
  openBlobBrowserRoute: OpenBlobBrowserRoute;
  openWriteQueueEntryRoute?: ((entryKey: string) => void) | undefined;
  requestAttributionProfileHydration: ExplorerAttributionProfileHydrationRequester;
  setDocumentIcon?: SetExplorerDocumentIcon | undefined;
  setSelectedId: (id: string | null) => void;
  showDocumentEditRanges: boolean;
  showLinkedDocumentActivationControls: boolean;
  unlinkDocument: (
    documentId: string,
    removedContainerId: string,
  ) => Promise<DocumentSummary | null>;
}

function getDocumentInfoLinkedContainerIds(input: {
  documentInfo: DocumentInfo | null;
  documentSummary: DocumentSummary | null;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
}): ReadonlyArray<string> {
  const { documentInfo, documentSummary, linkedContainerIdsByDocumentId } =
    input;
  if (documentSummary) {
    return getDocumentLinkedContainerIds({
      document: documentSummary,
      linkedContainerIdsByDocumentId,
    });
  }

  const defaultContainerIds = documentInfo?.local.containerId
    ? [documentInfo.local.containerId]
    : [];
  const documentId = documentInfo?.local.documentId;
  if (!documentId) {
    return defaultContainerIds;
  }

  const linkedContainerIds = linkedContainerIdsByDocumentId.get(documentId);
  return linkedContainerIds && linkedContainerIds.length > 0
    ? linkedContainerIds
    : defaultContainerIds;
}

function ExplorerDocumentInfoTabs(params: {
  activeTab: DocumentInfoTabId;
  idPrefix: string;
  setActiveTab: (tab: DocumentInfoTabId) => void;
}) {
  return (
    <MiniAppTabList
      activeTab={params.activeTab}
      idPrefix={params.idPrefix}
      label={EXPLORER_LABELS.documentInfoTabsLabel}
      onSelect={params.setActiveTab}
      tabs={DOCUMENT_INFO_TABS}
    />
  );
}

/** Who wrote what: the Attribution tab, split out of General. */
function ExplorerDocumentInfoAttributionSections(params: {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  documentInfo: DocumentInfo | null;
  loadDocumentAttributionRanges: ExplorerDocumentAttributionRangesLoader;
  requestAttributionProfileHydration: ExplorerAttributionProfileHydrationRequester;
  showDocumentEditRanges: boolean;
}) {
  return (
    <>
      <ExplorerDocumentInfoContributorsSection
        attributionUserLabelResolver={params.attributionUserLabelResolver}
        documentInfo={params.documentInfo}
      />
      {params.showDocumentEditRanges ? (
        <ExplorerDocumentInfoEditRangesSection
          attributionUserLabelResolver={params.attributionUserLabelResolver}
          documentInfo={params.documentInfo}
          loadDocumentAttributionRanges={params.loadDocumentAttributionRanges}
          requestAttributionProfileHydration={
            params.requestAttributionProfileHydration
          }
        />
      ) : null}
      <ExplorerDocumentInfoCharacterBlameSection
        attributionUserLabelResolver={params.attributionUserLabelResolver}
        documentInfo={params.documentInfo}
      />
      <ExplorerDocumentInfoBlameSection
        attributionUserLabelResolver={params.attributionUserLabelResolver}
        documentInfo={params.documentInfo}
      />
      <ExplorerDocumentInfoFieldBlameSection
        attributionUserLabelResolver={params.attributionUserLabelResolver}
        documentInfo={params.documentInfo}
      />
    </>
  );
}

function ExplorerDocumentInfoTabPanel(params: {
  activeTab: DocumentInfoTabId;
  activeContainerId: string | null;
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  activateLinkedContainer: (
    documentId: string,
    targetContainerId: string,
  ) => Promise<DocumentSummary | null>;
  canActivateLinkedContainer: boolean;
  canManageIcon: boolean;
  canUnlinkLinkedContainer: boolean;
  containerName: string | null;
  containersById: ReadonlyMap<string, ContainerNode>;
  defaultIcon: ThemedIcon;
  documentInfo: DocumentInfo | null;
  documentSummaryError: string | null;
  handleSelectIcon: (icon: string | null) => Promise<boolean>;
  hasAvatar: boolean;
  idPrefix: string;
  isLoadingDocumentSummary: boolean;
  linkedContainerIds: ReadonlyArray<string>;
  loadDocumentAttributionRanges: ExplorerDocumentAttributionRangesLoader;
  localId: string;
  logError: (message: string | Error, cause?: unknown) => void;
  nodes: ReadonlyArray<ContainerNode>;
  openBlobBrowserRoute: OpenBlobBrowserRoute;
  openWriteQueueEntryRoute?: ((entryKey: string) => void) | undefined;
  requestAttributionProfileHydration: ExplorerAttributionProfileHydrationRequester;
  selectedIcon: string | null;
  setSelectedId: (id: string | null) => void;
  showDocumentEditRanges: boolean;
  showLinkedDocumentActivationControls: boolean;
  unlinkDocument: (
    documentId: string,
    removedContainerId: string,
  ) => Promise<DocumentSummary | null>;
}) {
  return (
    <MiniAppTabPanel
      activeTab={params.activeTab}
      className="explorer-info-tab-panel"
      idPrefix={params.idPrefix}
    >
      {params.activeTab === "general" ? (
        <ExplorerDocumentInfoGeneralSection
          containerName={params.containerName}
          documentInfo={params.documentInfo}
          localId={params.localId}
          openWriteQueueEntryRoute={params.openWriteQueueEntryRoute}
        />
      ) : null}
      {params.activeTab === "icon" ? (
        <ExplorerIconTab
          avatarPrecedenceNotice={
            EXPLORER_LABELS.documentIconAvatarPrecedenceNotice
          }
          canManageIcon={params.canManageIcon}
          defaultIcon={params.defaultIcon}
          hasAvatar={params.hasAvatar}
          heading={EXPLORER_LABELS.documentIconHeading}
          onSelectIcon={params.handleSelectIcon}
          readOnlyNotice={EXPLORER_LABELS.documentIconReadOnlyNotice}
          selectedIcon={params.selectedIcon}
          subjectKey={params.localId}
          updateFailureLabel={EXPLORER_LABELS.documentIconUpdateFailure}
        />
      ) : null}
      {params.activeTab === "attribution" ? (
        <ExplorerDocumentInfoAttributionSections
          attributionUserLabelResolver={params.attributionUserLabelResolver}
          documentInfo={params.documentInfo}
          loadDocumentAttributionRanges={params.loadDocumentAttributionRanges}
          requestAttributionProfileHydration={
            params.requestAttributionProfileHydration
          }
          showDocumentEditRanges={params.showDocumentEditRanges}
        />
      ) : null}
      {params.activeTab === "links" ? (
        <>
          <ExplorerDocumentInfoLinksStatus
            documentSummaryError={params.documentSummaryError}
            isLoadingDocumentSummary={params.isLoadingDocumentSummary}
          />
          <ExplorerLinkedContainerSection
            activeContainerId={params.activeContainerId}
            activateLinkedContainer={params.activateLinkedContainer}
            canActivateSelectedDocument={params.canActivateLinkedContainer}
            canUnlinkSelectedDocument={params.canUnlinkLinkedContainer}
            linkedContainerIds={params.linkedContainerIds}
            logError={params.logError}
            nodes={params.nodes}
            selectedDocumentId={params.localId}
            setSelectedId={params.setSelectedId}
            showActivationControls={params.showLinkedDocumentActivationControls}
            unlinkDocument={params.unlinkDocument}
          />
          {params.documentInfo ? (
            <ExplorerDocumentInfoAuthorizingContainersSection
              containersById={params.containersById}
              documentInfo={params.documentInfo}
              setSelectedId={params.setSelectedId}
            />
          ) : null}
        </>
      ) : null}
      {params.activeTab === "blobs" && params.documentInfo ? (
        <ExplorerDocumentInfoAttachmentsSection
          documentInfo={params.documentInfo}
          openBlobBrowserRoute={params.openBlobBrowserRoute}
        />
      ) : null}
      {params.activeTab === "security" ? (
        <ExplorerDocumentInfoSecurityTab documentInfo={params.documentInfo} />
      ) : null}
    </MiniAppTabPanel>
  );
}

function useDocumentAttributionProfileHydration(
  documentInfo: DocumentInfo | null,
  requestAttributionProfileHydration: ExplorerAttributionProfileHydrationRequester,
) {
  useEffect(() => {
    if (!documentInfo?.remoteInfo) {
      return;
    }
    const contributorUserIds = documentInfo.remoteInfo.contributors.map(
      (contributor) => contributor.writerUserId,
    );
    if (contributorUserIds.length === 0) {
      return;
    }
    requestAttributionProfileHydration({
      contributorUserIds,
      documentId: documentInfo.local.documentId ?? documentInfo.local.localId,
    });
  }, [documentInfo, requestAttributionProfileHydration]);
}

function useExplorerDocumentInfoPanelState(params: Props) {
  const tabIdPrefix = useId();
  const [activeTab, setActiveTab] = useState<DocumentInfoTabId>("general");
  const { documentInfo, documentInfoError, isLoadingDocumentInfo } =
    useExplorerDocumentInfo({
      load: params.loadDocumentInfo,
      localId: params.localId,
    });
  const { documentSummary, documentSummaryError, isLoadingDocumentSummary } =
    useExplorerDocumentSummary({
      fallbackDocumentSummary: params.fallbackDocumentSummary,
      loadDocumentSummary: params.loadDocumentSummary,
      localId: params.localId,
    });
  // First occurrence wins on duplicate ids, matching getLinkedContainerDetails.
  const containersById = useMemo(() => {
    const byId = new Map<string, ContainerNode>();
    for (const node of params.nodes) {
      if (!byId.has(node.id)) byId.set(node.id, node);
    }
    return byId;
  }, [params.nodes]);
  const containerName =
    containersById.get(documentInfo?.local.containerId ?? params.containerId)
      ?.name ?? null;
  const title =
    params.documentTitle ??
    documentInfo?.local.title ??
    compactId(params.localId);
  // The summary is at hand when Get Info opens from the document; a cold link
  // shows the default glyph until the kind loads (and upgrades to an avatar
  // photo if the document has one).
  const documentKind =
    documentSummary?.documentKind ??
    documentInfo?.local.documentKind ??
    DEFAULT_DOCUMENT_KIND;
  const linkedContainerIds = getDocumentInfoLinkedContainerIds({
    documentInfo,
    documentSummary,
    linkedContainerIdsByDocumentId: params.linkedContainerIdsByDocumentId,
  });
  const hasRemoteDocument =
    !!documentSummary?.documentId || !!documentInfo?.local.documentId;
  const activeContainerId =
    documentSummary?.containerId ?? documentInfo?.local.containerId ?? null;
  const iconState = useExplorerDocumentInfoIcon({
    activeContainerId,
    containerId: params.containerId,
    documentAvatarSource: params.documentAvatarSource,
    documentInfo,
    documentKind,
    documentSummary,
    isContainerReadOnly: params.isContainerReadOnly,
    localId: params.localId,
    setDocumentIcon: params.setDocumentIcon,
  });

  useEffect(() => {
    setActiveTab("general");
  }, [params.localId]);
  useDocumentAttributionProfileHydration(
    documentInfo,
    params.requestAttributionProfileHydration,
  );

  return {
    activeTab,
    activeContainerId,
    canActivateDocumentLink:
      params.canActivateLinkedContainer && hasRemoteDocument,
    canUnlinkDocumentLink:
      params.canMutateDocumentLinks &&
      canWriteDocumentSummary(documentSummary) &&
      hasRemoteDocument &&
      linkedContainerIds.length > 1,
    containerName,
    containersById,
    documentInfo,
    documentInfoError,
    documentKind,
    documentSummaryError,
    iconState,
    isLoadingDocumentInfo,
    isLoadingDocumentSummary,
    linkedContainerIds,
    setActiveTab,
    tabIdPrefix,
    title,
  };
}

export function ExplorerDocumentInfoPanel(params: Props) {
  const model = useExplorerDocumentInfoPanelState(params);
  const { iconState } = model;

  return (
    <MiniAppPanel
      className="explorer-detail explorer-detail--document-info"
      key={params.localId}
      scroll
    >
      <ExplorerInfoHeader
        icon={
          <ExplorerDocumentInfoHeaderVisual
            avatarFallbackIcon={iconState.avatarFallbackIcon}
            avatarUrl={iconState.avatarUrl}
            documentKind={model.documentKind}
            icon={iconState.effectiveIcon}
          />
        }
        subject={model.title}
        title={EXPLORER_LABELS.documentInfoTitle}
      />
      <div className="explorer-info">
        <ExplorerDocumentInfoTabs
          activeTab={model.activeTab}
          idPrefix={model.tabIdPrefix}
          setActiveTab={model.setActiveTab}
        />
        {model.isLoadingDocumentInfo && !model.documentInfo ? (
          <MiniAppStatus>{EXPLORER_LABELS.documentInfoLoading}</MiniAppStatus>
        ) : null}
        {model.documentInfoError ? (
          <MiniAppStatus tone="error">{model.documentInfoError}</MiniAppStatus>
        ) : null}
        <ExplorerDocumentInfoTabPanel
          activeTab={model.activeTab}
          activeContainerId={model.activeContainerId}
          attributionUserLabelResolver={params.attributionUserLabelResolver}
          activateLinkedContainer={params.activateLinkedContainer}
          canActivateLinkedContainer={model.canActivateDocumentLink}
          canManageIcon={iconState.canManageIcon}
          canUnlinkLinkedContainer={model.canUnlinkDocumentLink}
          containerName={model.containerName}
          containersById={model.containersById}
          defaultIcon={iconState.defaultIcon}
          documentInfo={model.documentInfo}
          documentSummaryError={model.documentSummaryError}
          handleSelectIcon={iconState.handleSelectIcon}
          hasAvatar={iconState.hasAvatar}
          idPrefix={model.tabIdPrefix}
          isLoadingDocumentSummary={model.isLoadingDocumentSummary}
          linkedContainerIds={model.linkedContainerIds}
          loadDocumentAttributionRanges={params.loadDocumentAttributionRanges}
          localId={params.localId}
          logError={params.logError}
          nodes={params.nodes}
          openBlobBrowserRoute={params.openBlobBrowserRoute}
          openWriteQueueEntryRoute={params.openWriteQueueEntryRoute}
          requestAttributionProfileHydration={
            params.requestAttributionProfileHydration
          }
          selectedIcon={iconState.selectedIcon}
          setSelectedId={params.setSelectedId}
          showDocumentEditRanges={params.showDocumentEditRanges}
          showLinkedDocumentActivationControls={
            params.showLinkedDocumentActivationControls
          }
          unlinkDocument={params.unlinkDocument}
        />
      </div>
    </MiniAppPanel>
  );
}
