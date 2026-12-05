import type { DocumentInfo } from "@tearleads/client-sdk";
import {
  MiniAppButton,
  MiniAppInfoSection,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../../../components/mini-app/MiniAppTable";
import {
  EXPLORER_LABELS,
  getExplorerDocumentInfoBundleStateLabel,
  getExplorerDocumentInfoLinkedContainersLabel,
  getExplorerDocumentInfoManifestHistoryLabel,
  getExplorerDocumentInfoTargetCountsLabel,
} from "../../labels";
import {
  getDocumentSyncStatusLabel,
  getSyncRefusalReasonLabel,
} from "../../shared/syncAttentionPresentation";
import { ExplorerInfoIdRow } from "../ExplorerInfoIdRow";
import { getDocumentWriteQueueEntryKey } from "../sync/writeQueueItems";

function resolveRefusalLabel(
  local: DocumentInfo["local"] | undefined,
): string | null {
  if (!local) return null;
  if (local.syncFailureCode != null) {
    return (
      getSyncRefusalReasonLabel(local.syncFailureCode) ??
      local.syncFailureMessage ??
      local.syncFailureCode
    );
  }
  return local.syncFailureMessage ?? null;
}

function shouldShowInspectOutgoingLink(
  local: DocumentInfo["local"] | undefined,
  openWriteQueueEntryRoute: ((entryKey: string) => void) | undefined,
): boolean {
  if (!openWriteQueueEntryRoute || !local) return false;
  return (
    local.syncStatus === "error" ||
    local.syncStatus === "blocked" ||
    local.pendingUpdateCount > 0 ||
    local.pendingAttachmentCount > 0
  );
}

export function ExplorerDocumentInfoSyncRows(params: {
  local: DocumentInfo["local"] | undefined;
  localId: string;
  openWriteQueueEntryRoute?: ((entryKey: string) => void) | undefined;
}) {
  const { local, localId, openWriteQueueEntryRoute } = params;
  if (!local) return null;
  const refusalLabel = resolveRefusalLabel(local);
  const showOutgoingLink = shouldShowInspectOutgoingLink(
    local,
    openWriteQueueEntryRoute,
  );
  return (
    <>
      <MiniAppKeyValueRow label={EXPLORER_LABELS.documentInfoSyncStatusRow}>
        {getDocumentSyncStatusLabel(local.syncStatus)}
      </MiniAppKeyValueRow>
      {refusalLabel ? (
        <MiniAppKeyValueRow
          label={EXPLORER_LABELS.documentInfoLastRefusalRow}
          title={local.syncFailureMessage ?? refusalLabel}
        >
          <span>{refusalLabel}</span>
          {showOutgoingLink && openWriteQueueEntryRoute ? (
            <>
              {" "}
              <MiniAppButton
                onClick={() =>
                  openWriteQueueEntryRoute(
                    getDocumentWriteQueueEntryKey(localId),
                  )
                }
                variant="ghost"
              >
                {EXPLORER_LABELS.writeQueueInspectOutgoingAction}
              </MiniAppButton>
            </>
          ) : null}
        </MiniAppKeyValueRow>
      ) : null}
      {local.voidUpdateCount > 0 ? (
        <MiniAppKeyValueRow
          label={EXPLORER_LABELS.documentInfoVoidedUpdatesRow}
        >
          {String(local.voidUpdateCount)}
        </MiniAppKeyValueRow>
      ) : null}
      {local.peerPreemptionCount > 0 ? (
        <MiniAppKeyValueRow
          label={EXPLORER_LABELS.documentInfoPeerPreemptionsRow}
        >
          {String(local.peerPreemptionCount)}
        </MiniAppKeyValueRow>
      ) : null}
    </>
  );
}

function ExplorerDocumentInfoLocalSecuritySection(params: {
  documentInfo: DocumentInfo | null;
}) {
  const local = params.documentInfo?.local;
  const bundleState = local
    ? getExplorerDocumentInfoBundleStateLabel({
        hasContentKeyBundle: local.hasContentKeyBundle,
        hasDocumentKekTargets: local.hasDocumentKekTargets,
        hasDocumentManifestBundle: local.hasDocumentManifestBundle,
      })
    : "-";

  return (
    <MiniAppInfoSection
      heading={EXPLORER_LABELS.documentInfoLocalSecurityHeading}
    >
      <MiniAppKeyValueList>
        <MiniAppKeyValueRow label={EXPLORER_LABELS.documentInfoAccessEpochRow}>
          {local?.accessEpoch != null ? String(local.accessEpoch) : "-"}
        </MiniAppKeyValueRow>
        <ExplorerInfoIdRow
          label={EXPLORER_LABELS.documentInfoAccessStateHashRow}
          value={local?.accessStateHash}
        />
        <ExplorerInfoIdRow
          label={EXPLORER_LABELS.documentInfoLastCommitRow}
          value={local?.lastCommitLsn}
        />
        <ExplorerInfoIdRow
          label={EXPLORER_LABELS.documentInfoLocalManifestHashRow}
          value={local?.localDocumentManifestHash}
        />
        <MiniAppKeyValueRow label={EXPLORER_LABELS.documentInfoBundleStateRow}>
          {bundleState}
        </MiniAppKeyValueRow>
      </MiniAppKeyValueList>
    </MiniAppInfoSection>
  );
}

function ExplorerDocumentInfoRemoteSecuritySection(params: {
  documentInfo: DocumentInfo;
}) {
  const remoteInfo = params.documentInfo.remoteInfo;
  if (!remoteInfo) {
    return (
      <MiniAppInfoSection
        heading={EXPLORER_LABELS.documentInfoRemoteSecurityHeading}
      >
        <MiniAppStatus>
          {EXPLORER_LABELS.documentInfoNoRemoteInfo}
        </MiniAppStatus>
      </MiniAppInfoSection>
    );
  }

  return (
    <MiniAppInfoSection
      heading={EXPLORER_LABELS.documentInfoRemoteSecurityHeading}
    >
      <MiniAppKeyValueList>
        <ExplorerInfoIdRow
          label={EXPLORER_LABELS.documentInfoCurrentManifestHashRow}
          value={remoteInfo.currentManifestHash}
        />
        <ExplorerInfoIdRow
          label={EXPLORER_LABELS.documentInfoPreviousManifestHashRow}
          value={remoteInfo.previousManifestHash}
        />
        <MiniAppKeyValueRow label={EXPLORER_LABELS.documentInfoAccessEpochRow}>
          {remoteInfo.manifestEpoch != null
            ? String(remoteInfo.manifestEpoch)
            : "-"}
        </MiniAppKeyValueRow>
        <MiniAppKeyValueRow
          label={EXPLORER_LABELS.documentInfoDocumentManifestHistoryRow}
        >
          {getExplorerDocumentInfoManifestHistoryLabel({
            documentContainerManifestHistoryCount:
              remoteInfo.documentContainerManifestHistoryCount,
            documentManifestHistoryCount:
              remoteInfo.documentManifestHistoryCount,
          })}
        </MiniAppKeyValueRow>
        <MiniAppKeyValueRow
          label={EXPLORER_LABELS.documentInfoLinkedContainersRow}
        >
          {getExplorerDocumentInfoLinkedContainersLabel({
            linkedContainerKeyEpochCount:
              remoteInfo.linkedContainerKeyEpochCount,
            linkedContainerManifestCount:
              remoteInfo.linkedContainerManifestCount,
          })}
        </MiniAppKeyValueRow>
        <MiniAppKeyValueRow
          label={EXPLORER_LABELS.documentInfoContentKeyEpochRow}
        >
          {String(remoteInfo.contentKeyEpoch)}
        </MiniAppKeyValueRow>
        <ExplorerInfoIdRow
          label={EXPLORER_LABELS.documentInfoContentKeyHashRow}
          value={remoteInfo.contentKeyTargetHash}
        />
        <ExplorerInfoIdRow
          label={EXPLORER_LABELS.documentInfoDocumentKeyHashRow}
          value={remoteInfo.documentKeyTargetHash}
        />
        <MiniAppKeyValueRow label={EXPLORER_LABELS.documentInfoTargetCountRow}>
          {getExplorerDocumentInfoTargetCountsLabel({
            contentKeyTargetCount: remoteInfo.contentKeyTargetCount,
            documentKekTargetCount: remoteInfo.documentKekTargetCount,
          })}
        </MiniAppKeyValueRow>
      </MiniAppKeyValueList>
    </MiniAppInfoSection>
  );
}

export function ExplorerDocumentInfoSecurityTab(params: {
  documentInfo: DocumentInfo | null;
}) {
  return (
    <>
      <ExplorerDocumentInfoLocalSecuritySection
        documentInfo={params.documentInfo}
      />
      {params.documentInfo ? (
        <ExplorerDocumentInfoRemoteSecuritySection
          documentInfo={params.documentInfo}
        />
      ) : null}
    </>
  );
}
