import type { ContainerInfo } from "@tearleads/client-sdk";
import {
  MiniAppInfoSection,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../../../components/mini-app/MiniAppTable";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import {
  EXPLORER_LABELS,
  getExplorerDocumentInfoEpochLabel,
} from "../../labels";
import {
  type ExplorerAttributionUserLabelResolver,
  formatExplorerAccessEventDetail,
  formatExplorerAccessEventEpoch,
  formatExplorerVerifiedActor,
  getExplorerAttributionWriterLabel,
  getExplorerAttributionWriterTitle,
} from "../attributionDisplay";
import { ExplorerInfoIdRow } from "../ExplorerInfoIdRow";

function ExplorerContainerInfoLocalDetails(params: {
  containerId: string;
  containerInfo: ContainerInfo | null;
}) {
  const { containerId, containerInfo } = params;

  return (
    <MiniAppKeyValueList>
      <ExplorerInfoIdRow
        label={EXPLORER_LABELS.containerInfoIdRow}
        value={containerId}
      />
      {containerInfo ? (
        <>
          <MiniAppKeyValueRow
            label={EXPLORER_LABELS.containerInfoCreatedRow}
            title={containerInfo.local.createdAt}
          >
            {formatMiniAppDateTime(containerInfo.local.createdAt, {
              emptyFallback: "-",
            })}
          </MiniAppKeyValueRow>
          <MiniAppKeyValueRow
            label={EXPLORER_LABELS.containerInfoUpdatedRow}
            title={containerInfo.local.updatedAt}
          >
            {formatMiniAppDateTime(containerInfo.local.updatedAt, {
              emptyFallback: "-",
            })}
          </MiniAppKeyValueRow>
        </>
      ) : null}
    </MiniAppKeyValueList>
  );
}

export function ExplorerContainerInfoLocalSection(params: {
  containerId: string;
  containerInfo: ContainerInfo | null;
}) {
  const { containerId, containerInfo } = params;

  return (
    <MiniAppInfoSection
      heading={EXPLORER_LABELS.containerInfoLocalDetailsHeading}
    >
      <ExplorerContainerInfoLocalDetails
        containerId={containerId}
        containerInfo={containerInfo}
      />
    </MiniAppInfoSection>
  );
}

export function ExplorerContainerInfoAttributionSection(params: {
  containerInfo: ContainerInfo | null;
  containerNamesById?: ReadonlyMap<string, string> | undefined;
  resolveUserLabel: ExplorerAttributionUserLabelResolver | undefined;
}) {
  if (params.containerInfo?.attributionUnavailable) {
    return (
      <MiniAppInfoSection
        heading={EXPLORER_LABELS.containerInfoAccessEventsHeading}
      >
        <MiniAppStatus tone="error">
          {EXPLORER_LABELS.containerInfoAttributionUnavailable}
        </MiniAppStatus>
      </MiniAppInfoSection>
    );
  }
  const attribution = params.containerInfo?.attribution ?? null;
  const accessEvents = attribution?.accessEvents ?? [];
  const contributors = attribution?.metadataContributors ?? [];

  if (accessEvents.length === 0 && contributors.length === 0) {
    return (
      <MiniAppInfoSection
        heading={EXPLORER_LABELS.containerInfoAccessEventsHeading}
      >
        <MiniAppStatus>
          {EXPLORER_LABELS.containerInfoNoAttribution}
        </MiniAppStatus>
      </MiniAppInfoSection>
    );
  }

  return (
    <>
      {accessEvents.length > 0 ? (
        <MiniAppInfoSection
          heading={EXPLORER_LABELS.containerInfoAccessEventsHeading}
        >
          <MiniAppKeyValueList>
            {accessEvents.map((event) => {
              const actor = formatExplorerVerifiedActor(
                {
                  deviceId: event.signerDeviceId,
                  deviceLabel: event.signerDeviceLabel,
                  keyFingerprint: event.signerKeyFingerprint,
                  userId: event.signerUserId,
                },
                params.resolveUserLabel,
              );
              const detail = formatExplorerAccessEventDetail(
                event.eventType,
                event.detailJson,
                {
                  containerNamesById: params.containerNamesById,
                  resolveUserLabel: params.resolveUserLabel,
                },
              );
              const epochLabel = formatExplorerAccessEventEpoch(
                event.eventType,
                event.epoch,
                getExplorerDocumentInfoEpochLabel,
              );
              const parts = [
                detail,
                actor.label,
                epochLabel,
                formatMiniAppDateTime(event.signedAt, { emptyFallback: "" }),
              ].filter((part): part is string => Boolean(part));
              return (
                <MiniAppKeyValueRow
                  key={event.eventHash}
                  label={event.eventType}
                  title={
                    [detail, actor.title, event.signedAt, event.eventHash]
                      .filter(Boolean)
                      .join(" · ") || undefined
                  }
                >
                  {parts.join(" · ")}
                </MiniAppKeyValueRow>
              );
            })}
          </MiniAppKeyValueList>
        </MiniAppInfoSection>
      ) : null}
      {contributors.length > 0 ? (
        <MiniAppInfoSection
          heading={EXPLORER_LABELS.containerInfoMetadataContributorsHeading}
        >
          <MiniAppKeyValueList>
            {contributors.map((contributor) => (
              <MiniAppKeyValueRow
                key={`${contributor.writerUserId}:${contributor.writerKeyFingerprint}`}
                label={getExplorerAttributionWriterLabel(
                  contributor,
                  params.resolveUserLabel,
                )}
                title={getExplorerAttributionWriterTitle(
                  contributor,
                  params.resolveUserLabel,
                )}
              >
                {`${contributor.opCount} ${
                  contributor.opCount === 1
                    ? EXPLORER_LABELS.documentInfoContributorOpSingular
                    : EXPLORER_LABELS.documentInfoContributorOpPlural
                }`}
              </MiniAppKeyValueRow>
            ))}
          </MiniAppKeyValueList>
        </MiniAppInfoSection>
      ) : null}
    </>
  );
}
