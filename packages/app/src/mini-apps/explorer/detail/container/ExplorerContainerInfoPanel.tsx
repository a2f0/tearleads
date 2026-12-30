import type { ContainerInfo, ContainerNode } from "@tearleads/client-sdk";
import { type ReactNode, useEffect, useId } from "react";
import { normalizeStoredIcon } from "../../../../components/icons/storedIcon";
import { FolderIcon } from "../../../../components/icons/themedIcons";
import {
  MiniAppFormPanel,
  MiniAppStatus,
  type MiniAppTabDescriptor,
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../../../components/mini-app/MiniAppLayout";
import { EXPLORER_LABELS } from "../../labels";
import type { ExplorerInfoTabOf } from "../../model/explorerInfoPlace";
import type { MiniAppWindowPosition } from "../../types";
import {
  type ExplorerAttributionUserLabelResolver,
  extractExplorerAccessEventUserSubjectId,
} from "../attributionDisplay";
import { ExplorerIconTab } from "../ExplorerIconTab";
import { useExplorerInfoTab } from "../row-detail/ExplorerInfoNavigation";
import { ExplorerInfoUnlistedRow } from "../row-detail/ExplorerInfoRowDetail";
import {
  ExplorerContainerInfoActions,
  ExplorerContainerInfoHeader,
  ExplorerContainerInfoSharingProgress,
} from "./ExplorerContainerInfoChrome";
import {
  ExplorerContainerInfoAttributionSection,
  ExplorerContainerInfoLocalSection,
} from "./ExplorerContainerInfoLocalSection";
import {
  ExplorerContainerInfoSecuritySection,
  ExplorerContainerInfoSyncCursorsSection,
} from "./ExplorerContainerInfoSecuritySyncSections";
import {
  ExplorerContainerInfoNewShareSection,
  ExplorerContainerInfoPeerShareSection,
  ExplorerContainerInfoPrincipalGrantsSection,
} from "./ExplorerContainerInfoSharingSections";
import {
  type ExplorerContainerInfoPanelProps,
  type ExplorerContainerInfoShareDraft,
  useExplorerContainerInfoPanelState,
} from "./useExplorerContainerInfoPanelState";

type ContainerInfoTabId = ExplorerInfoTabOf<"container-info">;

const CONTAINER_INFO_TABS: ReadonlyArray<
  MiniAppTabDescriptor<ContainerInfoTabId>
> = [
  { id: "general", label: EXPLORER_LABELS.containerInfoGeneralTab },
  { id: "icon", label: EXPLORER_LABELS.containerInfoIconTab },
  { id: "attribution", label: EXPLORER_LABELS.containerInfoAttributionTab },
  { id: "sharing", label: EXPLORER_LABELS.containerInfoSharingTab },
  { id: "security", label: EXPLORER_LABELS.containerInfoSecurityTab },
  { id: "sync", label: EXPLORER_LABELS.containerInfoSyncTab },
];

function ContainerInfoRemoteStatus(params: {
  containerInfo: ContainerInfo | null;
  containerInfoError: string | null;
  isLoadingContainerInfo: boolean;
}) {
  if (params.isLoadingContainerInfo && !params.containerInfo) {
    return (
      <MiniAppStatus>{EXPLORER_LABELS.containerInfoLoading}</MiniAppStatus>
    );
  }

  if (params.containerInfoError) {
    return (
      <MiniAppStatus tone="error">{params.containerInfoError}</MiniAppStatus>
    );
  }

  return null;
}

function ExplorerContainerInfoSharingSections(params: {
  containerNamesById: ReadonlyMap<string, string>;
  canShareContainer: boolean;
  canShareWithPeer: boolean;
  isSubmitting: boolean;
  onOpenGrant: (
    grant: {
      containerId: string;
      subjectId: string;
      subjectType: "group" | "user";
    },
    position?: MiniAppWindowPosition,
  ) => void;
  onShareWithPeer: () => void;
  peerUserId: string | null;
  remoteInfo: NonNullable<ContainerInfo["remoteInfo"]>;
  resolveUserLabel: ExplorerAttributionUserLabelResolver | undefined;
  setPanelError: (error: string | null) => void;
  shareDraft: ExplorerContainerInfoShareDraft;
}) {
  const showPeerShare =
    params.canShareContainer &&
    params.canShareWithPeer &&
    params.peerUserId !== null;

  return (
    <>
      <ExplorerContainerInfoPrincipalGrantsSection
        canChangeGrantPermission={params.shareDraft.canChangeGrantPermission}
        containerNamesById={params.containerNamesById}
        remoteInfo={params.remoteInfo}
        onChangeGrantPermission={params.shareDraft.onChangeGrantPermission}
        onOpenGrant={params.onOpenGrant}
        resolveUserLabel={params.resolveUserLabel}
      />
      {params.canShareContainer ? (
        <ExplorerContainerInfoNewShareSection
          isSubmitting={params.isSubmitting}
          setPanelError={params.setPanelError}
          shareDraft={params.shareDraft}
        />
      ) : null}
      {showPeerShare ? (
        <ExplorerContainerInfoPeerShareSection
          isSubmitting={params.isSubmitting}
          onShareWithPeer={params.onShareWithPeer}
        />
      ) : null}
    </>
  );
}

// Remote-only tabs say so once loading settles without an error and the
// container still has no remote info, and while offline that it may be old. A
// row that a link names stays named: its table can still come with the network.
function ExplorerContainerInfoRemoteNote(params: {
  activeTab: ContainerInfoTabId;
  containerInfoError: string | null;
  hasRemoteInfo: boolean;
  isLoadingContainerInfo: boolean;
  online: boolean;
}) {
  if (
    params.activeTab === "general" ||
    params.activeTab === "icon" ||
    params.activeTab === "attribution"
  ) {
    return null;
  }
  if (params.hasRemoteInfo) {
    return params.online ? null : (
      <MiniAppStatus>{EXPLORER_LABELS.containerInfoOffline}</MiniAppStatus>
    );
  }
  if (params.isLoadingContainerInfo || params.containerInfoError) {
    return null;
  }
  return (
    <>
      <MiniAppStatus>{EXPLORER_LABELS.containerInfoNoRemoteInfo}</MiniAppStatus>
      <ExplorerInfoUnlistedRow />
    </>
  );
}

function ExplorerContainerInfoTabPanel(params: {
  activeTab: ContainerInfoTabId;
  canManageIcon: boolean;
  containerIcon: string | null;
  containerId: string;
  containerInfo: ContainerInfo | null;
  containerInfoError: string | null;
  containerNamesById: ReadonlyMap<string, string>;
  canShareContainer: boolean;
  canShareWithPeer: boolean;
  idPrefix: string;
  isLoadingContainerInfo: boolean;
  isSubmitting: boolean;
  onOpenGrant: (
    grant: {
      containerId: string;
      subjectId: string;
      subjectType: "group" | "user";
    },
    position?: MiniAppWindowPosition,
  ) => void;
  onShareWithPeer: () => void;
  online: boolean;
  peerUserId: string | null;
  primaryDocumentSettings: ReactNode;
  resolveUserLabel: ExplorerAttributionUserLabelResolver | undefined;
  setContainerIcon: (
    containerId: string,
    icon: string | null,
  ) => Promise<ContainerNode | null>;
  setPanelError: (error: string | null) => void;
  shareDraft: ExplorerContainerInfoShareDraft;
}) {
  const remoteInfo = params.containerInfo?.remoteInfo ?? null;

  return (
    <MiniAppTabPanel
      activeTab={params.activeTab}
      className="explorer-info-tab-panel"
      idPrefix={params.idPrefix}
    >
      {params.activeTab === "general" ? (
        <ExplorerContainerInfoLocalSection
          containerId={params.containerId}
          containerInfo={params.containerInfo}
        />
      ) : null}
      <div hidden={params.activeTab !== "general"}>
        {params.primaryDocumentSettings}
      </div>
      {params.activeTab === "icon" ? (
        <ExplorerIconTab
          canManageIcon={params.canManageIcon}
          defaultIcon={FolderIcon}
          heading={EXPLORER_LABELS.containerIconHeading}
          onSelectIcon={async (icon) =>
            Boolean(await params.setContainerIcon(params.containerId, icon))
          }
          readOnlyNotice={EXPLORER_LABELS.containerIconReadOnlyNotice}
          selectedIcon={normalizeStoredIcon(params.containerIcon)}
          subjectKey={params.containerId}
          updateFailureLabel={EXPLORER_LABELS.containerIconUpdateFailure}
        />
      ) : null}
      {params.activeTab === "attribution" ? (
        <ExplorerContainerInfoAttributionSection
          containerInfo={params.containerInfo}
          containerNamesById={params.containerNamesById}
          resolveUserLabel={params.resolveUserLabel}
        />
      ) : null}
      <ExplorerContainerInfoRemoteNote
        activeTab={params.activeTab}
        containerInfoError={params.containerInfoError}
        hasRemoteInfo={remoteInfo !== null}
        // There is no info at all until the first load has started.
        isLoadingContainerInfo={
          params.isLoadingContainerInfo || params.containerInfo === null
        }
        online={params.online}
      />
      {params.activeTab === "sharing" && remoteInfo ? (
        <ExplorerContainerInfoSharingSections
          containerNamesById={params.containerNamesById}
          canShareContainer={params.canShareContainer}
          canShareWithPeer={params.canShareWithPeer}
          isSubmitting={params.isSubmitting}
          remoteInfo={remoteInfo}
          onOpenGrant={params.onOpenGrant}
          onShareWithPeer={params.onShareWithPeer}
          peerUserId={params.peerUserId}
          resolveUserLabel={params.resolveUserLabel}
          setPanelError={params.setPanelError}
          shareDraft={params.shareDraft}
        />
      ) : null}
      {params.activeTab === "security" && remoteInfo ? (
        <ExplorerContainerInfoSecuritySection
          containerNamesById={params.containerNamesById}
          remoteInfo={remoteInfo}
        />
      ) : null}
      {params.activeTab === "sync" && remoteInfo ? (
        <ExplorerContainerInfoSyncCursorsSection remoteInfo={remoteInfo} />
      ) : null}
    </MiniAppTabPanel>
  );
}

function ExplorerContainerInfoFrame(params: {
  activeTab: ContainerInfoTabId;
  panel: ExplorerContainerInfoPanelProps;
  state: ReturnType<typeof useExplorerContainerInfoPanelState>;
  setActiveTab: (tab: ContainerInfoTabId) => void;
  tabIdPrefix: string;
}) {
  const { activeTab, panel, setActiveTab, state, tabIdPrefix } = params;
  const {
    containerInfo,
    containerInfoError,
    handleShareWithPeer,
    isLoadingContainerInfo,
    isSubmitting,
    setPanelError,
    shareDraft,
  } = state;

  return (
    <div className="explorer-info-frame" hidden={isSubmitting}>
      <div className="explorer-info">
        <MiniAppTabList
          activeTab={activeTab}
          idPrefix={tabIdPrefix}
          label={EXPLORER_LABELS.containerInfoTabsLabel}
          onSelect={setActiveTab}
          tabs={CONTAINER_INFO_TABS}
        />
        <ContainerInfoRemoteStatus
          containerInfo={containerInfo}
          containerInfoError={containerInfoError}
          isLoadingContainerInfo={isLoadingContainerInfo}
        />
        <ExplorerContainerInfoTabPanel
          activeTab={activeTab}
          canManageIcon={panel.canManageIcon}
          containerIcon={panel.containerIcon}
          containerId={panel.containerId}
          containerInfo={containerInfo}
          containerInfoError={containerInfoError}
          containerNamesById={panel.containerNamesById}
          canShareContainer={panel.canShareContainer}
          canShareWithPeer={panel.canShareWithPeer}
          idPrefix={tabIdPrefix}
          isLoadingContainerInfo={isLoadingContainerInfo}
          isSubmitting={isSubmitting}
          onOpenGrant={panel.onOpenGrant}
          onShareWithPeer={handleShareWithPeer}
          online={panel.online}
          peerUserId={panel.peerUserId}
          primaryDocumentSettings={panel.primaryDocumentSettings}
          resolveUserLabel={panel.resolveUserLabel}
          setContainerIcon={panel.setContainerIcon}
          setPanelError={setPanelError}
          shareDraft={shareDraft}
        />
      </div>
    </div>
  );
}

/** Starts over for another folder, whose rows are not among this one's. */
export function ExplorerContainerInfoPanel(
  params: ExplorerContainerInfoPanelProps,
) {
  return <ExplorerContainerInfoPage key={params.containerId} {...params} />;
}

function collectContainerAttributionUserIds(
  attribution: NonNullable<ContainerInfo["attribution"]>,
): string[] {
  const ids = new Set<string>();
  for (const ev of attribution.accessEvents) {
    ids.add(ev.signerUserId);
    const subjectUserId = extractExplorerAccessEventUserSubjectId(
      ev.eventType,
      ev.detailJson,
    );
    if (subjectUserId) ids.add(subjectUserId);
  }
  for (const contributor of attribution.metadataContributors) {
    ids.add(contributor.writerUserId);
  }
  for (const span of attribution.metadataSpans) {
    if (span.writerUserId) ids.add(span.writerUserId);
    if (span.authorUserId) ids.add(span.authorUserId);
  }
  return [...ids];
}

function ExplorerContainerInfoPage(params: ExplorerContainerInfoPanelProps) {
  const state = useExplorerContainerInfoPanelState(params);
  const [activeTab, setActiveTab] = useExplorerInfoTab(
    CONTAINER_INFO_TABS,
    "general",
  );
  const tabIdPrefix = useId();
  const { containerInfo, isSubmitting, shareDraft, submitState } = state;

  useEffect(() => {
    const hydrate = params.requestAttributionProfileHydration;
    const attribution = containerInfo?.attribution;
    if (!hydrate || !attribution) return;
    const contributorUserIds = collectContainerAttributionUserIds(attribution);
    if (contributorUserIds.length === 0) return;
    hydrate({
      contributorUserIds,
      documentId: params.containerId,
    });
  }, [
    containerInfo?.attribution,
    params.containerId,
    params.requestAttributionProfileHydration,
  ]);

  return (
    <MiniAppFormPanel
      className="explorer-detail explorer-detail--container-info"
      onSubmit={state.handleShare}
      scroll
    >
      <ExplorerContainerInfoHeader
        containerIcon={params.containerIcon}
        containerId={params.containerId}
        containerName={params.containerName}
      />
      {submitState.status === "submitting" ? (
        <ExplorerContainerInfoSharingProgress mode={submitState.mode} />
      ) : null}
      {/* Keep the General field's save owner mounted during sharing. */}
      <ExplorerContainerInfoFrame
        activeTab={activeTab}
        panel={params}
        setActiveTab={setActiveTab}
        state={state}
        tabIdPrefix={tabIdPrefix}
      />
      {state.panelError ? (
        <MiniAppStatus tone="error">{state.panelError}</MiniAppStatus>
      ) : null}
      <ExplorerContainerInfoActions
        draftShareRecipientId={
          shareDraft.subjectType === "group"
            ? shareDraft.groupId
            : shareDraft.userId
        }
        isLoadingContainerInfo={state.isLoadingContainerInfo}
        isSubmitting={isSubmitting}
        isUnchangedGrant={shareDraft.isUnchangedGrant}
        isUpdatingGrant={shareDraft.isUpdatingGrant}
        showShareButton={
          !isSubmitting &&
          params.canShareContainer &&
          activeTab === "sharing" &&
          Boolean(state.containerInfo?.remoteInfo)
        }
      />
    </MiniAppFormPanel>
  );
}
