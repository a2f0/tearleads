import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const SYSTEM_SLOT_VERSIONS_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/local-trust/SystemSlotVersions",
    `
    system-folder-uploaded-on-the-slot-it-was-made-on | UploadCurrentSlot=FALSE | OneFolder | Every enrolled install must upload the current v2 slot: a first launch that uploads the pre-enrollment slot it made its copy on, while another install uploads the current one, gives the account two folders because the API arbitrates within a slot and not between slots.
    `,
  );
