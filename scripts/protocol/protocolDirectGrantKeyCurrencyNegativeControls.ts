import type { NegativeControl } from "./protocolNegativeControlTypes";

const MODULE = "formal/tla/container-keying/DirectGrantKeyCurrency.tla";
const CONFIG = "formal/tla/container-keying/DirectGrantKeyCurrency.cfg";

export const DIRECT_GRANT_KEY_CURRENCY_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  [
    {
      id: "direct-grant-write-keeps-outdated-wrap",
      module: MODULE,
      config: CONFIG,
      constants: { RekeyBeforeWrite: "FALSE" },
      expect: { kind: "invariant", name: "NoAvoidableExposure" },
      why: "A device that knows of the removal and may give the folder a new key still writes for the removed device.",
    },
    {
      id: "direct-grant-key-look-skips-grants",
      module: MODULE,
      config: CONFIG,
      constants: { LookAtDirectGrants: "FALSE" },
      expect: { kind: "liveness", name: "KeyLookEndsExposure" },
      why: "If only writers further down write, nobody who may give the folder a new key ever does.",
    },
    {
      id: "direct-grant-writers-wait-for-rekey",
      module: MODULE,
      config: CONFIG,
      constants: { WaitForRekey: "TRUE" },
      expect: { kind: "liveness", name: "LimitedNeverStuck" },
      why: "A removal carries no folder keys, so a writer who was granted a folder further down would wait for somebody else.",
    },
    {
      id: "direct-grant-refused-rekey-holds-write",
      module: MODULE,
      config: CONFIG,
      constants: { HoldWriteAfterRefusal: "TRUE" },
      expect: { kind: "liveness", name: "CapableNeverStuck" },
      why: "A device that cannot vouch for the user can never finish the new key, and would never write again.",
    },
    {
      id: "direct-grant-refuses-outdated-reads",
      module: MODULE,
      config: CONFIG,
      constants: { RefuseStaleReads: "TRUE" },
      expect: { kind: "invariant", name: "HonestReadsAvailable" },
      why: "An honest server serves the outdated wrap after every removal, and a reader cannot replace it.",
    },
    {
      id: "direct-grant-missing-devices-suppresses-incident",
      module: MODULE,
      config: CONFIG,
      constants: { RefuseMissingCitedDevices: "FALSE" },
      expect: { kind: "invariant", name: "MissingCitedDevicesRecordIncident" },
      why: "HTTP 404 or an empty device chain for a cited userDeviceStateHash must record a security incident and refuse unvouched pinning (#4527).",
    },
  ];
