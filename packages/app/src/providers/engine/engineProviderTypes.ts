import type { EngineClient } from "@tearleads/client-sdk";
import type { EngineWaitReason } from "@tearleads/client-sdk/sqlite";
import type { CreateEngineClientOptions } from "../../host/AppHostConfig";
import type { EngineProviderState } from "./engineProviderMachine";
import type {
  EngineHostSnapshot,
  EngineLifecycleControls,
  EngineLifecycleSnapshot,
} from "./engineProviderTeardown";

export interface EngineHostContextValue {
  readonly available: boolean;
  readonly client: EngineClient | null;
  readonly close: () => Promise<void>;
  readonly deleteDatabase: (current?: () => boolean) => Promise<void>;
  readonly getHostSnapshot: () => EngineHostSnapshot;
  readonly lifecycleSnapshot: EngineLifecycleSnapshot;
  readonly open: (options: CreateEngineClientOptions) => Promise<EngineClient>;
  readonly publishLifecycle: (
    snapshot: EngineLifecycleSnapshot,
    controls: EngineLifecycleControls,
  ) => void;
  readonly purgeIdentityDatabase: (signingFingerprint: string) => Promise<void>;
  readonly reopenLifecycle: () => void;
  readonly retryLifecycle: () => void;
  readonly state: EngineProviderState;
  readonly subscribeHostState: (listener: () => void) => () => void;
  readonly terminateNow: () => void;
  readonly engineWait: EngineWaitReason | null;
}
