import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const HISTORICAL_POLICY_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/container-keying/NoBrickedDevice",
    `
    deleted-authority-proof-withheld | ServeDeletedAuthority=FALSE | HonestServerNeverRefused | A fresh device must receive public authority evidence after group deletion.
    history-only-authority-proof-withheld | ServeHistoryOnlyAuthority=FALSE | liveness:DeviceEventuallyCurrent | Current grants cannot gate proof delivery for citations in served history.
    `,
  );
