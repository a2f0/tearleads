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
import { EXPLORER_LABELS } from "../../labels";
import {
  type ExplorerAttributionUserLabelResolver,
  getExplorerAttributionWriterLabel,
  getExplorerAttributionWriterTitle,
} from "../attributionDisplay";
import { ExplorerInfoIdRow } from "../ExplorerInfoIdRow";
import { ExplorerAccessEventList } from "../sharing/ExplorerAccessEventList";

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
          <ExplorerAccessEventList
            containerNamesById={params.containerNamesById}
            events={accessEvents}
            resolveUserLabel={params.resolveUserLabel}
          />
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
