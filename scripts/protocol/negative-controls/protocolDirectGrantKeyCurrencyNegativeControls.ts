import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const DIRECT_GRANT_KEY_CURRENCY_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/container-keying/DirectGrantKeyCurrency",
    `
    direct-grant-write-keeps-outdated-wrap | RekeyBeforeWrite=FALSE | NoAvoidableExposure | A device that knows of the removal and may give the folder a new key still writes for the removed device.
    direct-grant-key-look-skips-grants | LookAtDirectGrants=FALSE | liveness:KeyLookEndsExposure | If only writers further down write, nobody who may give the folder a new key ever does.
    direct-grant-writers-wait-for-rekey | WaitForRekey=TRUE | liveness:LimitedNeverStuck | A removal carries no folder keys, so a writer who was granted a folder further down would wait for somebody else.
    direct-grant-refused-rekey-holds-write | HoldWriteAfterRefusal=TRUE | liveness:CapableNeverStuck | A device that cannot vouch for the user can never finish the new key, and would never write again.
    direct-grant-refuses-outdated-reads | RefuseStaleReads=TRUE | HonestReadsAvailable | An honest server serves the outdated wrap after every removal, and a reader cannot replace it.
    direct-grant-missing-devices-suppresses-incident | RefuseMissingCitedDevices=FALSE | MissingCitedDevicesRecordIncident | HTTP 404 or an empty device chain for a cited userDeviceStateHash must record a security incident instead of suppressing refusal (#4527).
    direct-grant-missing-devices-pins-unvouched | RefuseMissingCitedDevices=FALSE | NoUnvouchedPinOnMissingDevices | HTTP 404 or an empty device chain for a cited userDeviceStateHash must never pin an unvouched identity (#4527).
    `,
  );
