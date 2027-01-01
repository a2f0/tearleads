import type {
  DocumentSummary,
  DomainSyncSnapshot,
  SyncLaneSnapshot,
} from "@tearleads/client-sdk";
import { type ReactNode, useId } from "react";
import {
  MiniAppButton,
  MiniAppInfoSection,
  MiniAppStatus,
  type MiniAppTabDescriptor,
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../../../components/mini-app/MiniAppLayout";
import { MiniAppTableActionButton } from "../../../../components/mini-app/MiniAppTable";
import { formatByteLength } from "../../../../utils/formatByteLength";
import { EXPLORER_LABELS, getExplorerSyncLaneCountLabel } from "../../labels";
import type { ExplorerInfoTabOf } from "../../model/explorerInfoPlace";
import { useExplorerDocumentSummary } from "../document/useExplorerDocumentSummary";
import { useExplorerInfoTab } from "../row-detail/ExplorerInfoNavigation";
import { detailDateRow, ExplorerDetailRows } from "./ExplorerDetailRows";
import {
  ExplorerSyncLaneProgress,
  ExplorerSyncLaneStatusBadge,
} from "./ExplorerSyncLaneShared";
import {
  formatExplorerSyncLaneBoolean,
  formatSyncLaneRunDuration,
  getExplorerSyncLaneProgressPercent,
  getSyncLaneLastActionLabel,
  getSyncLanePhaseLabel,
} from "./ExplorerSyncLaneUtils";

type SyncLaneProgress = NonNullable<SyncLaneSnapshot["progress"]>;

function formatSyncLaneProgressPercent(lane: SyncLaneSnapshot): string {
  return `${getExplorerSyncLaneProgressPercent(lane)}%`;
}

function formatSyncLaneProgressBytes(progress: SyncLaneProgress): string {
  return `${formatByteLength(progress.bytesUploaded)} / ${formatByteLength(
    progress.bytesTotal,
  )}`;
}

function formatSyncLaneProgressParts(progress: SyncLaneProgress): string {
  return `${progress.partsCompleted.toLocaleString()} / ${progress.partsTotal.toLocaleString()}`;
}

/** How a document lane's detail reaches the document being synced. */
export interface ExplorerSyncLaneDocumentLinks {
  loadDocumentSummary: (localId: string) => Promise<DocumentSummary | null>;
  /** Opens the document itself, as selecting it in a folder does. */
  openDocument: (localId: string, containerId: string) => void;
}

/** Where a lane's Label and Key lead: the thing the lane syncs. */
interface SyncLaneSubjectLink {
  label: string;
  onOpen: () => void;
}

const DOCUMENT_LANE_KEY_PREFIX = "documents:";

function SyncLaneSubjectValue(params: {
  children: ReactNode;
  link: SyncLaneSubjectLink | null;
  name: string;
}) {
  return params.link ? (
    <MiniAppTableActionButton
      aria-label={`${params.link.label}: ${params.name}`}
      onClick={params.link.onOpen}
    >
      {params.children}
    </MiniAppTableActionButton>
  ) : (
    params.children
  );
}

function ExplorerSyncLaneGeneralSection(params: {
  lane: SyncLaneSnapshot;
  onOpenBlobDetail?: ((storageKey: string) => void) | undefined;
  subject: SyncLaneSubjectLink | null;
}) {
  const { lane, subject } = params;
  const blobStorageKey = lane.blobStorageKey;

  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.syncLanesGeneralHeading}>
      <ExplorerDetailRows
        rows={[
          {
            label: EXPLORER_LABELS.syncLanesLabelRow,
            title: lane.label,
            value: (
              <SyncLaneSubjectValue link={subject} name={lane.label}>
                {lane.label}
              </SyncLaneSubjectValue>
            ),
          },
          {
            label: EXPLORER_LABELS.syncLanesKeyRow,
            title: lane.key,
            value: (
              <SyncLaneSubjectValue link={subject} name={lane.key}>
                <code>{lane.key}</code>
              </SyncLaneSubjectValue>
            ),
          },
          {
            label: EXPLORER_LABELS.syncLanesPhaseColumn,
            value: getSyncLanePhaseLabel(lane.phase),
          },
          {
            label: EXPLORER_LABELS.syncLanesStatusColumn,
            value: <ExplorerSyncLaneStatusBadge status={lane.status} />,
          },
          {
            label: EXPLORER_LABELS.syncLanesRegistrationRow,
            value: lane.registrationIndex.toLocaleString(),
          },
          {
            label: EXPLORER_LABELS.syncLanesCountsColumn,
            value: getExplorerSyncLaneCountLabel(lane),
          },
          {
            label: EXPLORER_LABELS.syncLanesProgressColumn,
            value: <ExplorerSyncLaneProgress lane={lane} />,
          },
          {
            label: EXPLORER_LABELS.syncLanesProgressPercentRow,
            value: formatSyncLaneProgressPercent(lane),
          },
          blobStorageKey !== null && params.onOpenBlobDetail
            ? {
                label: EXPLORER_LABELS.syncLanesBlobRow,
                title: blobStorageKey,
                value: (
                  <MiniAppButton
                    variant="ghost"
                    onClick={() => {
                      params.onOpenBlobDetail?.(blobStorageKey);
                    }}
                  >
                    {EXPLORER_LABELS.syncLanesOpenBlobAction}
                  </MiniAppButton>
                ),
              }
            : null,
        ]}
      />
    </MiniAppInfoSection>
  );
}

// A document lane opens its document once the summary says which folder shows
// it; an orphaned or unhydrated one stays plain text.
function ExplorerSyncLaneDocumentGeneral(params: {
  documentLinks: ExplorerSyncLaneDocumentLinks;
  lane: SyncLaneSnapshot;
  localId: string;
  onOpenBlobDetail?: ((storageKey: string) => void) | undefined;
}) {
  const { documentLinks, localId } = params;
  const { documentSummary } = useExplorerDocumentSummary({
    fallbackDocumentSummary: null,
    loadDocumentSummary: documentLinks.loadDocumentSummary,
    localId,
  });
  const containerId = documentSummary?.containerId ?? null;
  return (
    <ExplorerSyncLaneGeneralSection
      lane={params.lane}
      onOpenBlobDetail={params.onOpenBlobDetail}
      subject={
        containerId === null
          ? null
          : {
              label: EXPLORER_LABELS.syncLanesOpenDocumentAction,
              onOpen: () => documentLinks.openDocument(localId, containerId),
            }
      }
    />
  );
}

function ExplorerSyncLaneGeneral(params: {
  documentLinks?: ExplorerSyncLaneDocumentLinks | undefined;
  lane: SyncLaneSnapshot;
  onOpenBlobDetail?: ((storageKey: string) => void) | undefined;
}) {
  const { documentLinks, lane, onOpenBlobDetail } = params;
  if (documentLinks && lane.key.startsWith(DOCUMENT_LANE_KEY_PREFIX)) {
    return (
      <ExplorerSyncLaneDocumentGeneral
        documentLinks={documentLinks}
        // Remount per document so its summary load starts fresh.
        key={lane.key}
        lane={lane}
        localId={lane.key.slice(DOCUMENT_LANE_KEY_PREFIX.length)}
        onOpenBlobDetail={onOpenBlobDetail}
      />
    );
  }
  const { blobStorageKey } = lane;
  return (
    <ExplorerSyncLaneGeneralSection
      lane={lane}
      onOpenBlobDetail={onOpenBlobDetail}
      subject={
        blobStorageKey !== null && onOpenBlobDetail
          ? {
              label: EXPLORER_LABELS.syncLanesOpenBlobAction,
              onOpen: () => onOpenBlobDetail(blobStorageKey),
            }
          : null
      }
    />
  );
}

function ExplorerSyncLaneTimingSection(params: { lane: SyncLaneSnapshot }) {
  const { lane } = params;

  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.syncLanesTimingHeading}>
      <ExplorerDetailRows
        rows={[
          {
            label: EXPLORER_LABELS.syncLanesRequestedRow,
            value: formatExplorerSyncLaneBoolean(lane.requested),
          },
          {
            label: EXPLORER_LABELS.syncLanesRunningRow,
            value: formatExplorerSyncLaneBoolean(lane.running),
          },
          {
            label: EXPLORER_LABELS.syncLanesLastActionColumn,
            value: getSyncLaneLastActionLabel(lane.lastAction),
          },
          detailDateRow(
            EXPLORER_LABELS.syncLanesLastActionAtRow,
            lane.lastActionAt,
          ),
          detailDateRow(
            EXPLORER_LABELS.syncLanesLastRequestedRow,
            lane.lastRequestedAt,
          ),
          detailDateRow(
            EXPLORER_LABELS.syncLanesLastStartedRow,
            lane.lastStartedAt,
          ),
          detailDateRow(
            EXPLORER_LABELS.syncLanesLastCompletedRow,
            lane.lastCompletedAt,
          ),
          detailDateRow(
            EXPLORER_LABELS.syncLanesLastFailedRow,
            lane.lastFailedAt,
          ),
          {
            label: EXPLORER_LABELS.syncLanesLastRunDurationRow,
            value: formatSyncLaneRunDuration(lane, (run) => run.lastMs),
          },
          {
            label: EXPLORER_LABELS.syncLanesAverageRunDurationRow,
            value: formatSyncLaneRunDuration(
              lane,
              (run) => run.totalMs / run.count,
            ),
          },
          {
            label: EXPLORER_LABELS.syncLanesMaxRunDurationRow,
            value: formatSyncLaneRunDuration(lane, (run) => run.maxMs),
          },
          {
            label: EXPLORER_LABELS.syncLanesLastErrorRow,
            title: lane.lastError,
            value: lane.lastError ?? EXPLORER_LABELS.syncLanesNoError,
          },
        ]}
      />
    </MiniAppInfoSection>
  );
}

function ExplorerSyncLaneProgressSection(params: {
  progress: SyncLaneProgress | null;
}) {
  const { progress } = params;
  if (!progress) {
    return null;
  }

  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.syncLanesProgressHeading}>
      <ExplorerDetailRows
        rows={[
          {
            label: EXPLORER_LABELS.syncLanesBytesRow,
            value: formatSyncLaneProgressBytes(progress),
          },
          {
            label: EXPLORER_LABELS.syncLanesPartsRow,
            value: formatSyncLaneProgressParts(progress),
          },
        ]}
      />
    </MiniAppInfoSection>
  );
}

function ExplorerSyncLaneCoordinatorSection(params: {
  snapshot: DomainSyncSnapshot;
}) {
  const { snapshot } = params;

  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.syncLanesCoordinatorHeading}>
      <ExplorerDetailRows
        rows={[
          {
            label: EXPLORER_LABELS.syncLanesPendingWorkRow,
            value: formatExplorerSyncLaneBoolean(snapshot.hasPendingWork),
          },
          {
            label: EXPLORER_LABELS.syncLanesPumpActiveRow,
            value: formatExplorerSyncLaneBoolean(snapshot.pumpActive),
          },
          detailDateRow(
            EXPLORER_LABELS.syncLanesSnapshotUpdatedRow,
            snapshot.updatedAt,
          ),
        ]}
      />
    </MiniAppInfoSection>
  );
}

type SyncLaneDetailTabId = ExplorerInfoTabOf<"sync-lane-detail">;

type SyncLaneDetailTabs = ReadonlyArray<
  MiniAppTabDescriptor<SyncLaneDetailTabId>
>;

const NO_TABS: SyncLaneDetailTabs = [];

function getSyncLaneDetailTabs(lane: SyncLaneSnapshot): SyncLaneDetailTabs {
  return [
    { id: "general", label: EXPLORER_LABELS.syncLanesGeneralHeading },
    { id: "timing", label: EXPLORER_LABELS.syncLanesTimingHeading },
    // The upload-progress tab only exists for lanes carrying multipart
    // progress, mirroring the section's former conditional render.
    ...(lane.progress
      ? [
          {
            id: "progress" as const,
            label: EXPLORER_LABELS.syncLanesProgressHeading,
          },
        ]
      : []),
    { id: "coordinator", label: EXPLORER_LABELS.syncLanesCoordinatorHeading },
  ];
}

function ExplorerSyncLaneDetailTabPanel(params: {
  activeTab: SyncLaneDetailTabId;
  documentLinks?: ExplorerSyncLaneDocumentLinks | undefined;
  idPrefix: string;
  lane: SyncLaneSnapshot;
  onOpenBlobDetail?: ((storageKey: string) => void) | undefined;
  snapshot: DomainSyncSnapshot;
}) {
  const { activeTab, lane, snapshot } = params;

  return (
    <MiniAppTabPanel
      activeTab={activeTab}
      className="explorer-info-tab-panel"
      idPrefix={params.idPrefix}
    >
      {activeTab === "general" ? (
        <ExplorerSyncLaneGeneral
          documentLinks={params.documentLinks}
          lane={lane}
          onOpenBlobDetail={params.onOpenBlobDetail}
        />
      ) : null}
      {activeTab === "timing" ? (
        <ExplorerSyncLaneTimingSection lane={lane} />
      ) : null}
      {activeTab === "progress" ? (
        <ExplorerSyncLaneProgressSection progress={lane.progress} />
      ) : null}
      {activeTab === "coordinator" ? (
        <ExplorerSyncLaneCoordinatorSection snapshot={snapshot} />
      ) : null}
    </MiniAppTabPanel>
  );
}

export function ExplorerSyncLaneDetail(params: {
  documentLinks?: ExplorerSyncLaneDocumentLinks | undefined;
  laneKey: string;
  onOpenBlobDetail?: ((storageKey: string) => void) | undefined;
  snapshot: DomainSyncSnapshot;
}) {
  const tabIdPrefix = useId();
  const lane = params.snapshot.lanes.find(
    (candidate) => candidate.key === params.laneKey,
  );
  const tabs = lane ? getSyncLaneDetailTabs(lane) : NO_TABS;
  // A live snapshot can drop the progress tab out from under an active
  // selection (upload finishes); the first tab then shows in its place, so the
  // panel below never renders empty.
  const [activeTab, selectTab] = useExplorerInfoTab(tabs, "general");

  if (!lane) {
    return (
      <MiniAppStatus>
        {EXPLORER_LABELS.syncLanesLaneNotFound} <code>{params.laneKey}</code>
      </MiniAppStatus>
    );
  }

  return (
    <div className="explorer-info explorer-sync-lane-detail">
      <MiniAppTabList
        activeTab={activeTab}
        idPrefix={tabIdPrefix}
        label={EXPLORER_LABELS.syncLanesDetailTabsLabel}
        onSelect={selectTab}
        tabs={tabs}
      />
      <ExplorerSyncLaneDetailTabPanel
        activeTab={activeTab}
        documentLinks={params.documentLinks}
        idPrefix={tabIdPrefix}
        lane={lane}
        onOpenBlobDetail={params.onOpenBlobDetail}
        snapshot={params.snapshot}
      />
    </div>
  );
}
