import type { NegativeControl } from "./protocolNegativeControlTypes";

const MODULE = "formal/tla/local-trust/SystemSlotVersions.tla";
const CONFIG = "formal/tla/local-trust/SystemSlotVersions.cfg";

export const SYSTEM_SLOT_VERSIONS_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  [
    {
      id: "system-folder-uploaded-on-the-slot-it-was-made-on",
      module: MODULE,
      config: CONFIG,
      constants: { UploadCurrentSlot: "FALSE" },
      expect: { kind: "invariant", name: "OneFolder" },
      why: "Every enrolled install must upload the current v2 slot: a first launch that uploads the pre-enrollment slot it made its copy on, while another install uploads the current one, gives the account two folders because the API arbitrates within a slot and not between slots.",
    },
  ];
