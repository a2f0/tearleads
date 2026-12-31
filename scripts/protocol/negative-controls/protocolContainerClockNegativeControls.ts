import type { NegativeControl } from "./protocolNegativeControlTypes";

const MODULE = "formal/tla/local-trust/authoring/ContainerClockDiscipline.tla";
const CONFIG = "formal/tla/local-trust/authoring/ContainerClockDiscipline.cfg";

export const CONTAINER_CLOCK_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  {
    id: "share-ack-stamps-wall-clock",
    module: MODULE,
    config: CONFIG,
    constants: { ResolveShareClockInTx: "FALSE" },
    expect: { kind: "invariant", name: "NoPhantomPendingWrite" },
    why: "Persisting a container share with client wall clock after the response leaves local_updated_at > server_updated_at and strands a phantom pending write.",
  },
  {
    id: "create-settle-checks-before-clearing-intent",
    module: MODULE,
    config: CONFIG,
    constants: { SettleCreateBeforeClockCheck: "FALSE" },
    expect: { kind: "invariant", name: "NoPhantomPendingWrite" },
    why: "Checking pending structural intents before settling a create preserves a faster client clock on a clean seeded create, stranding a phantom pending write.",
  },
  {
    id: "hydration-trusts-stale-pending-prescan",
    module: MODULE,
    config: CONFIG,
    constants: { ClampStalePreScanInTx: "FALSE" },
    expect: { kind: "invariant", name: "NoPhantomPendingWrite" },
    why: "Trusting a pre-transaction pending-work scan after the queued update settles lets hydration re-introduce local_updated_at > server_updated_at.",
  },
  {
    id: "hydration-prescan-clobbers-concurrent-edit",
    module: MODULE,
    config: CONFIG,
    constants: { ProtectNewEditFromPreScanInTx: "FALSE" },
    expect: { kind: "invariant", name: "PendingWorkPreservesClock" },
    why: "Trusting a clean pre-transaction scan after a concurrent local edit lands overwrites the newer local edit clock.",
  },
  {
    id: "conflict-settlement-skips-clock-clamp",
    module: MODULE,
    config: CONFIG,
    constants: { ClampOnConflictSettlement: "FALSE" },
    expect: { kind: "invariant", name: "NoPhantomPendingWrite" },
    why: "Settling a container's last pending metadata update or adopted create without clamping local_updated_at leaves a phantom pending write.",
  },
];
