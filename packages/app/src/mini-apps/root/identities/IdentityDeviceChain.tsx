import type { RootIdentityDetail } from "@tearleads/client-sdk";
import {
  MiniAppInfoHeading,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../../components/mini-app/MiniAppTable";
import { formatByteLength } from "../../../utils/formatByteLength";
import { formatRootTimestamp } from "./rootDisplay";

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** How long and how large the identity's signed device chain is. */
export function IdentityDeviceChain({
  deviceChain,
}: {
  deviceChain: RootIdentityDetail["deviceChain"];
}) {
  return (
    <>
      <MiniAppInfoHeading>Device Chain</MiniAppInfoHeading>
      {deviceChain ? (
        <MiniAppKeyValueList aria-label="Device chain">
          <MiniAppKeyValueRow label="Length">
            {plural(deviceChain.length, "state")}
          </MiniAppKeyValueRow>
          <MiniAppKeyValueRow label="Size">
            {formatByteLength(deviceChain.byteLength)}
          </MiniAppKeyValueRow>
          <MiniAppKeyValueRow label="Devices">
            {`${deviceChain.activeDeviceCount} active, ${deviceChain.removedDeviceCount} removed`}
          </MiniAppKeyValueRow>
          <MiniAppKeyValueRow label="Key Epoch">
            {deviceChain.keyEpoch}
          </MiniAppKeyValueRow>
          <MiniAppKeyValueRow label="Last Changed">
            {formatRootTimestamp(deviceChain.headStoredAt)}
          </MiniAppKeyValueRow>
        </MiniAppKeyValueList>
      ) : (
        <MiniAppStatus>No device chain stored.</MiniAppStatus>
      )}
    </>
  );
}
