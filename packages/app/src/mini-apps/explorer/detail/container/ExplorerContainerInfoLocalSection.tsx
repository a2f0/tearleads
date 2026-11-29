import type { ContainerInfo } from "@tearleads/client-sdk";
import { MiniAppInfoSection } from "../../../../components/mini-app/MiniAppLayout";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../../../components/mini-app/MiniAppTable";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import { EXPLORER_LABELS } from "../../labels";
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
