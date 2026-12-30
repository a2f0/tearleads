import {
  type BlobStore,
  type ContainerNode,
  DEFAULT_DOCUMENT_KIND,
  type DocumentInfo,
  type DocumentSummary,
} from "@tearleads/client-sdk";
import { useEffect, useId, useMemo } from "react";
import type { ThemedIcon } from "../../../../components/icons/iconGlyph";
import {
  MiniAppPanel,
  MiniAppStatus,
  type MiniAppTabDescriptor,
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../../../components/mini-app/MiniAppLayout";
import type { SetExplorerDocumentIcon } from "../../../../stores/explorer/useSetExplorerDocumentIcon";
import type { ExplorerAttributionProfileHydrationRequester } from "../../hooks/explorerAttributionReadModel";
import { EXPLORER_LABELS } from "../../labels";
import { canWriteDocumentSummary } from "../../model/containerRules";
import type { ExplorerInfoTabOf } from "../../model/explorerInfoPlace";
import { getDocumentLinkedContainerIds } from "../../model/targetOptions";
import type { ExplorerAttributionUserLabelResolver } from "../attributionDisplay";
import { compactId } from "../compactId";
import {
  ExplorerDocumentInfoHeaderVisual,
  ExplorerIconTab,
} from "../ExplorerIconTab";
import { ExplorerInfoHeader } from "../ExplorerInfoHeader";
import { useExplorerInfoTab } from "../row-detail/ExplorerInfoNavigation";
import { ExplorerDocumentInfoAttachmentsSection } from "./ExplorerDocumentInfoAttachmentsSection";
import { ExplorerDocumentInfoAttributionSections } from "./ExplorerDocumentInfoAttributionSections";
import {
  ExplorerDocumentInfoAuthorizingContainersSection,
  ExplorerDocumentInfoLinkHistorySection,
  ExplorerDocumentInfoLinksStatus,
} from "./ExplorerDocumentInfoContainersSection";
import { ExplorerDocumentInfoGeneralSection } from "./ExplorerDocumentInfoGeneralSections";
import { ExplorerDocumentInfoSecurityTab } from "./ExplorerDocumentInfoSecuritySections";
import { ExplorerLinkedContainerSection } from "./ExplorerLinkedContainers";
import type { OpenBlobBrowserRoute } from "./explorerDocumentInfoAttachmentRows";
import { useExplorerDocumentInfo } from "./useExplorerDocumentInfo";
import { useExplorerDocumentInfoIcon } from "./useExplorerDocumentInfoIcon";
import { useExplorerDocumentSummary } from "./useExplorerDocumentSummary";

type DocumentInfoTabId = ExplorerInfoTabOf<"document-info">;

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
  /** Where the avatar loads from; the running client's store when absent. */
  avatarBlobStore?: BlobStore | null | undefined;
  canMutateDocumentLinks: boolean;
  containerId: string;
  documentTitle: string | undefined;
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  fallbackDocumentSummary: DocumentSummary | null;
  isContainerReadOnly?: ((containerId: string | null) => boolean) | undefined;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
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
            <>
              <ExplorerDocumentInfoAuthorizingContainersSection
                containersById={params.containersById}
                documentInfo={params.documentInfo}
                setSelectedId={params.setSelectedId}
              />
              <ExplorerDocumentInfoLinkHistorySection
                attributionUserLabelResolver={
                  params.attributionUserLabelResolver
                }
                containersById={params.containersById}
                documentInfo={params.documentInfo}
              />
            </>
          ) : null}
        </>
      ) : null}
      {params.activeTab === "blobs" && params.documentInfo ? (
        <ExplorerDocumentInfoAttachmentsSection
          attributionUserLabelResolver={params.attributionUserLabelResolver}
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

function collectAttributionProfileUserIds(
  attribution: NonNullable<DocumentInfo["attribution"]>,
): string[] {
  const ids = new Set<string>(
    attribution.contributors.map((contributor) => contributor.writerUserId),
  );
  for (const ev of attribution.linkEvents ?? []) {
    ids.add(ev.signerUserId);
  }
  for (const ev of attribution.attachmentEvents ?? []) {
    ids.add(ev.binderUserId);
    if (ev.uploaderUserId) ids.add(ev.uploaderUserId);
  }
  return [...ids];
}

function useDocumentAttributionProfileHydration(
  documentInfo: DocumentInfo | null,
  requestAttributionProfileHydration: ExplorerAttributionProfileHydrationRequester,
) {
  useEffect(() => {
    const attribution = documentInfo?.attribution;
    if (!attribution) return;
    const contributorUserIds = collectAttributionProfileUserIds(attribution);
    if (contributorUserIds.length === 0) return;
    requestAttributionProfileHydration({
      contributorUserIds,
      documentId: documentInfo.local.documentId ?? documentInfo.local.localId,
    });
  }, [documentInfo, requestAttributionProfileHydration]);
}

function useExplorerDocumentInfoPanelState(params: Props) {
  const tabIdPrefix = useId();
  const [activeTab, setActiveTab] = useExplorerInfoTab(
    DOCUMENT_INFO_TABS,
    "general",
  );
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
    avatarBlobStore: params.avatarBlobStore,
    containerId: params.containerId,
    documentInfo,
    documentKind,
    documentSummary,
    isContainerReadOnly: params.isContainerReadOnly,
    localId: params.localId,
    setDocumentIcon: params.setDocumentIcon,
  });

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
            thumbnailUrl={iconState.thumbnailUrl}
          />
        }
        subject={model.title}
        title={EXPLORER_LABELS.documentInfoTitle}
      />
      <div className="explorer-info">
        <MiniAppTabList
          activeTab={model.activeTab}
          idPrefix={model.tabIdPrefix}
          label={EXPLORER_LABELS.documentInfoTabsLabel}
          onSelect={model.setActiveTab}
          tabs={DOCUMENT_INFO_TABS}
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
