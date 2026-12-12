import type { NegativeControl } from "./protocolNegativeControlTypes";

const MODULE = "formal/tla/local-trust/SystemSlotVersions.tla";
const CONFIG = "formal/tla/local-trust/SystemSlotVersions.cfg";

export const SYSTEM_SLOT_VERSIONS_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  [
    {
      id: "system-folder-uploaded-before-account-listing",
      module: MODULE,
      config: CONFIG,
      constants: { ListBeforeUpload: "FALSE" },
      expect: { kind: "invariant", name: "OneFolder" },
      why: "An install must list the account root before it uploads its copy of a system folder: the account's folder may sit on the other slot version, which the API accepts beside it.",
    },
    {
      id: "system-folder-decided-before-listed-name",
      module: MODULE,
      config: CONFIG,
      constants: { WaitForNames: "FALSE" },
      expect: { kind: "invariant", name: "OneFolder" },
      why: "A paired install knows an earlier-slot folder only by its name, so it must not decide the account has none while a listed system folder's name is still downloading.",
    },
    {
      id: "system-folder-listing-return-taken-as-listed",
      module: MODULE,
      config: CONFIG,
      constants: { ConfirmListing: "FALSE" },
      expect: { kind: "invariant", name: "OneFolder" },
      why: "A listing call that returns after a failed request, or after joining a crawl of other lanes, has not listed the account root's children; an install that reads it as a listing sees no folder and makes a second one.",
    },
    {
      id: "installs-race-the-first-system-folder",
      module: MODULE,
      config: CONFIG,
      constants: { RaceFirstFolder: "TRUE" },
      expect: { kind: "invariant", name: "OneFolder" },
      why: "The model's assumption is load-bearing: two installs that both list an account with no folder and then upload different slot versions still give it two, because the API cannot arbitrate between slots.",
    },
  ];
