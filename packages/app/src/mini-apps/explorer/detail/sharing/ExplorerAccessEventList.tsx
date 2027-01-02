import type { ContainerInfo } from "@tearleads/client-sdk";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../../../components/mini-app/MiniAppTable";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import { getExplorerDocumentInfoEpochLabel } from "../../labels";
import {
  type ExplorerAttributionUserLabelResolver,
  formatExplorerAccessEventDetail,
  formatExplorerAccessEventEpoch,
  formatExplorerVerifiedActor,
} from "../attributionDisplay";

type AccessEvent = NonNullable<
  ContainerInfo["attribution"]
>["accessEvents"][number];

/** Signed access events as rows: what happened, who signed it, and when. */
export function ExplorerAccessEventList(params: {
  containerNamesById?: ReadonlyMap<string, string> | undefined;
  events: ReadonlyArray<AccessEvent>;
  resolveUserLabel: ExplorerAttributionUserLabelResolver | undefined;
}) {
  const { containerNamesById, events, resolveUserLabel } = params;
  return (
    <MiniAppKeyValueList>
      {events.map((event) => {
        const actor = formatExplorerVerifiedActor(
          {
            deviceId: event.signerDeviceId,
            deviceLabel: event.signerDeviceLabel,
            keyFingerprint: event.signerKeyFingerprint,
            userId: event.signerUserId,
          },
          resolveUserLabel,
        );
        const detail = formatExplorerAccessEventDetail(
          event.eventType,
          event.detailJson,
          { containerNamesById, resolveUserLabel },
        );
        const epochLabel = formatExplorerAccessEventEpoch(
          event.eventType,
          event.epoch,
          getExplorerDocumentInfoEpochLabel,
        );
        const signedAt = formatMiniAppDateTime(event.signedAt, {
          emptyFallback: "",
        });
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
            {[detail, actor.label, epochLabel, signedAt]
              .filter(Boolean)
              .join(" · ")}
          </MiniAppKeyValueRow>
        );
      })}
    </MiniAppKeyValueList>
  );
}
