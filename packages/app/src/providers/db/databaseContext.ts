import type { DatabaseSnapshot, DatabaseStatus } from "@tearleads/client-sdk";
import { createContext } from "react";

export interface DatabaseContextValue
  extends Omit<DatabaseSnapshot, "execSql" | "status"> {
  readonly clearWorker: () => void;
  readonly ensureIdentityReady: (signingFingerprint: string) => Promise<void>;
  readonly purgeIdentityDatabase: (signingFingerprint: string) => Promise<void>;
  readonly purgeWorker: (current?: () => boolean) => Promise<void>;
  readonly rustEngineBacked?: boolean | undefined;
  readonly status: DatabaseStatus | "disabled";
  readonly waitingForAnotherTab?: boolean | undefined;
}

export const DatabaseContext = createContext<DatabaseContextValue | null>(null);
