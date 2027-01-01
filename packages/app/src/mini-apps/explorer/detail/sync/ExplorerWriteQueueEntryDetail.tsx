import type {
  DomainSyncSnapshot,
  PendingWriteQueueItem,
} from "@tearleads/client-sdk";
import type { ComponentProps } from "react";
import { MiniAppInfoSection } from "../../../../components/mini-app/MiniAppLayout";
import { EXPLORER_LABELS } from "../../labels";
import { detailDateRow, ExplorerDetailRows } from "./ExplorerDetailRows";
import {
  ExplorerWriteQueueEntryActionsSection,
  type WriteQueueEntryDetailActions,
} from "./ExplorerWriteQueueRowActions";
import {
  formatHeldPlacePath,
  getBlockedReasonLabel,
  getLeaverReason,
  getOperationError,
  getOperationLabel,
  getStatusLabel,
  getWriteQueueItemName,
  getWriteQueueItemTypeLabel,
} from "./writeQueueItems";

export type { WriteQueueEntryDetailActions } from "./ExplorerWriteQueueRowActions";

function isOrganizationBillingBlocked(
  organizationId: string | null,
  billingBlockedOrganizationId: string | null,
  billingBlockedOrganizationIds?: ReadonlySet<string> | undefined,
): boolean {
  if (organizationId === null) return false;
  return (
    organizationId === billingBlockedOrganizationId ||
    Boolean(billingBlockedOrganizationIds?.has(organizationId))
  );
}

/** The queued write and what may be holding it back. */
interface WriteQueueEntryContext {
  billingBlockedOrganizationId: string | null;
  billingBlockedOrganizationIds?: ReadonlySet<string> | undefined;
  isAuthenticated: boolean;
  item: PendingWriteQueueItem;
  online: boolean;
  organizationNamesById: ReadonlyMap<string, string>;
  snapshot: DomainSyncSnapshot;
}

// Global blockers stall every write, so they lead the "why is this stuck?"
// summary regardless of this entry's own state.
function getWriteQueueEntryBlockerReasons(
  params: WriteQueueEntryContext,
): string[] {
  const { item } = params;
  const reasons: string[] = [];

  if (!params.online) {
    reasons.push(EXPLORER_LABELS.writeQueueWaitingForNetwork);
  }
  if (!params.isAuthenticated) {
    reasons.push(EXPLORER_LABELS.writeQueueSignedOut);
  }
  if (
    item.organizationId !== null &&
    isOrganizationBillingBlocked(
      item.organizationId,
      params.billingBlockedOrganizationId,
      params.billingBlockedOrganizationIds,
    )
  ) {
    const organization =
      params.organizationNamesById.get(item.organizationId) ??
      item.organizationId;
    reasons.push(
      `${EXPLORER_LABELS.writeQueueBillingPausedMessage} ${organization}.`,
    );
  }

  return reasons;
}

function getWriteQueueEntryBlockedReasons(
  item: PendingWriteQueueItem,
): string[] {
  const reasons = new Set<string>();
  const codes = [
    item.primaryRefusalCode,
    item.heldPlace !== undefined ? ("folder_place_changed" as const) : null,
    ...item.operations.map((operation) => operation.refusalCode),
  ];
  for (const code of codes) {
    if (code === null) continue;
    const label = getBlockedReasonLabel(code);
    if (label !== null) reasons.add(label);
  }
  return Array.from(reasons);
}

function getWriteQueueEntryErrorReasons(item: PendingWriteQueueItem): string[] {
  const errors = new Set<string>();
  for (const operation of item.operations) {
    const error = getOperationError(operation);
    if (error) errors.add(error);
  }
  return Array.from(
    errors,
    (error) => `${EXPLORER_LABELS.writeQueueEntryReasonErrorPrefix} ${error}`,
  );
}

// When nothing is actively wrong, say why the change is simply waiting: behind
// an earlier blocked change, an idle coordinator, or its turn in the queue.
function getWriteQueueEntryWaitingReason(
  item: PendingWriteQueueItem,
  snapshot: DomainSyncSnapshot,
): string {
  if (item.status === "blocked") {
    return EXPLORER_LABELS.writeQueueEntryReasonBlocked;
  }
  if (!snapshot.pumpActive && snapshot.hasPendingWork) {
    return EXPLORER_LABELS.writeQueueEntryReasonPumpIdle;
  }
  return EXPLORER_LABELS.writeQueueEntryReasonQueued;
}

function getWriteQueueEntryReasons(
  params: WriteQueueEntryContext,
): ReadonlyArray<string> {
  const reasons = [
    ...getWriteQueueEntryBlockerReasons(params),
    ...getWriteQueueEntryBlockedReasons(params.item),
    ...getWriteQueueEntryErrorReasons(params.item),
  ];
  const leaverReason = getLeaverReason(params.item);
  if (leaverReason !== null) reasons.push(leaverReason);
  if (reasons.length === 0) {
    reasons.push(getWriteQueueEntryWaitingReason(params.item, params.snapshot));
  }
  return reasons;
}

function ExplorerWriteQueueEntryReasonSection(params: {
  reasons: ReadonlyArray<string>;
}) {
  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.writeQueueEntryReasonHeading}>
      <ul className="explorer-write-queue-entry-reasons" role="status">
        {params.reasons.map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
      </ul>
    </MiniAppInfoSection>
  );
}

function buildGeneralEntryRows(params: {
  containerNamesById: ReadonlyMap<string, string>;
  item: PendingWriteQueueItem;
  organizationNamesById: ReadonlyMap<string, string>;
}): ComponentProps<typeof ExplorerDetailRows>["rows"] {
  const { containerNamesById, item, organizationNamesById } = params;
  const organizationLabel = item.organizationId
    ? (organizationNamesById.get(item.organizationId) ?? item.organizationId)
    : "-";
  const containerLabel = item.containerId
    ? (containerNamesById.get(item.containerId) ?? item.containerId)
    : "-";
  const verifiedPath = formatHeldPlacePath(item.heldPlace, containerNamesById);
  return [
    {
      label: EXPLORER_LABELS.writeQueueEntryNameRow,
      value: getWriteQueueItemName(item),
    },
    {
      label: EXPLORER_LABELS.writeQueueEntryTypeRow,
      value: getWriteQueueItemTypeLabel(item),
    },
    {
      label: EXPLORER_LABELS.writeQueueEntryStatusRow,
      value: (
        <span
          className={`explorer-write-queue-status explorer-write-queue-status--${item.status}`}
        >
          {getStatusLabel(item.status)}
        </span>
      ),
    },
    {
      label: EXPLORER_LABELS.writeQueueEntryOrganizationRow,
      title: item.organizationId,
      value: organizationLabel,
    },
    {
      label: EXPLORER_LABELS.writeQueueEntryContainerRow,
      title: item.containerId,
      value: containerLabel,
    },
    verifiedPath.length > 0
      ? {
          label: EXPLORER_LABELS.writeQueueEntryVerifiedPathRow,
          title: item.heldPlace?.heldPath,
          value: verifiedPath,
        }
      : null,
    {
      label: EXPLORER_LABELS.writeQueueEntryLocalIdRow,
      title: item.localId,
      value: <code>{item.localId}</code>,
    },
    {
      label: EXPLORER_LABELS.writeQueueEntryRemoteIdRow,
      title: item.remoteId,
      value: item.remoteId ? <code>{item.remoteId}</code> : "-",
    },
    detailDateRow(EXPLORER_LABELS.writeQueueEntryCreatedRow, item.createdAt),
    detailDateRow(EXPLORER_LABELS.writeQueueEntryUpdatedRow, item.updatedAt),
  ];
}

function ExplorerWriteQueueEntryGeneralSection(params: {
  containerNamesById: ReadonlyMap<string, string>;
  item: PendingWriteQueueItem;
  organizationNamesById: ReadonlyMap<string, string>;
}) {
  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.writeQueueEntryGeneralHeading}>
      <ExplorerDetailRows rows={buildGeneralEntryRows(params)} />
    </MiniAppInfoSection>
  );
}

function ExplorerWriteQueueEntryOperationsSection(params: {
  containerNamesById: ReadonlyMap<string, string>;
  item: PendingWriteQueueItem;
}) {
  const { item } = params;

  return (
    <MiniAppInfoSection
      heading={EXPLORER_LABELS.writeQueueEntryOperationsHeading}
    >
      {item.operations.map((operation) => {
        const error = getOperationError(operation);
        const blockedReasonLabel =
          operation.refusalCode !== null
            ? getBlockedReasonLabel(operation.refusalCode)
            : null;
        return (
          <ExplorerDetailRows
            key={operation.kind}
            rows={[
              {
                label: getOperationLabel(
                  operation,
                  item,
                  params.containerNamesById,
                ),
                value: getStatusLabel(operation.status),
              },
              blockedReasonLabel !== null
                ? {
                    label: EXPLORER_LABELS.writeQueueEntryBlockedReasonRow,
                    value: blockedReasonLabel,
                  }
                : null,
              operation.kind !== "attachment" || error !== null
                ? {
                    label: EXPLORER_LABELS.writeQueueEntryLastErrorRow,
                    title: error,
                    value: error ?? EXPLORER_LABELS.writeQueueEntryNoError,
                  }
                : null,
              operation.lastAttemptedAt !== null
                ? detailDateRow(
                    EXPLORER_LABELS.writeQueueEntryLastAttemptRow,
                    operation.lastAttemptedAt,
                  )
                : null,
              detailDateRow(
                EXPLORER_LABELS.writeQueueEntryCreatedRow,
                operation.createdAt,
              ),
              operation.updatedAt !== null
                ? detailDateRow(
                    EXPLORER_LABELS.writeQueueEntryUpdatedRow,
                    operation.updatedAt,
                  )
                : null,
            ]}
          />
        );
      })}
    </MiniAppInfoSection>
  );
}

export function ExplorerWriteQueueEntryDetail(
  params: WriteQueueEntryContext & {
    actions?: WriteQueueEntryDetailActions | undefined;
    containerNamesById: ReadonlyMap<string, string>;
  },
) {
  const billingBlocked = isOrganizationBillingBlocked(
    params.item.organizationId,
    params.billingBlockedOrganizationId,
    params.billingBlockedOrganizationIds,
  );
  const reasons = getWriteQueueEntryReasons(params);

  return (
    <div className="explorer-info explorer-write-queue-entry-detail">
      <ExplorerWriteQueueEntryReasonSection reasons={reasons} />
      <ExplorerWriteQueueEntryActionsSection
        actions={params.actions}
        billingBlocked={billingBlocked}
        containerNamesById={params.containerNamesById}
        item={params.item}
      />
      <ExplorerWriteQueueEntryGeneralSection
        containerNamesById={params.containerNamesById}
        item={params.item}
        organizationNamesById={params.organizationNamesById}
      />
      <ExplorerWriteQueueEntryOperationsSection
        containerNamesById={params.containerNamesById}
        item={params.item}
      />
    </div>
  );
}
