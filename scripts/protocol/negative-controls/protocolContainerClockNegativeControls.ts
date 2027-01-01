import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const CONTAINER_CLOCK_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/local-trust/authoring/ContainerClockDiscipline",
    `
    share-ack-stamps-wall-clock | ResolveShareClockInTx=FALSE | NoPhantomPendingWrite | Persisting a container share with client wall clock after the response leaves local_updated_at > server_updated_at and strands a phantom pending write.
    create-settle-checks-before-clearing-intent | SettleCreateBeforeClockCheck=FALSE | NoPhantomPendingWrite | Checking pending structural intents before settling a create preserves a faster client clock on a clean seeded create, stranding a phantom pending write.
    hydration-trusts-stale-pending-prescan | ClampStalePreScanInTx=FALSE | NoPhantomPendingWrite | Trusting a pre-transaction pending-work scan after the queued update settles lets hydration re-introduce local_updated_at > server_updated_at.
    hydration-prescan-clobbers-concurrent-edit | ProtectNewEditFromPreScanInTx=FALSE | PendingWorkPreservesClock | Trusting a clean pre-transaction scan after a concurrent local edit lands overwrites the newer local edit clock.
    conflict-settlement-skips-clock-clamp | ClampOnConflictSettlement=FALSE | NoPhantomPendingWrite | Settling a container's last pending metadata update or adopted create without clamping local_updated_at leaves a phantom pending write.
    `,
  );
