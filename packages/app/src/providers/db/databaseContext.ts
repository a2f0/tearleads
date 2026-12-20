import type { DatabaseSnapshot, DatabaseStatus } from "@tearleads/client-sdk";
import type { EngineWaitReason } from "@tearleads/client-sdk/sqlite";
import { createContext } from "react";

export interface DatabaseContextValue
  extends Omit<DatabaseSnapshot, "execSql" | "status"> {
  readonly clearWorker: () => void;
  readonly ensureIdentityReady: (signingFingerprint: string) => Promise<void>;
  readonly purgeIdentityDatabase: (signingFingerprint: string) => Promise<void>;
  readonly purgeWorker: (current?: () => boolean) => Promise<void>;
  readonly rustEngineBacked?: boolean | undefined;
  readonly status: DatabaseStatus | "disabled";
  readonly engineWait?: EngineWaitReason | null | undefined;
}

export const DatabaseContext = createContext<DatabaseContextValue | null>(null);
