import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import { gateTransactionMethod } from "./gateDatabaseTransaction";

export function gateTransactionExecuteAfterExecution(input: {
  readonly database: ApiDatabase;
  readonly occurrence: number;
  readonly reached: () => void;
  readonly release: Promise<void>;
}): ApiDatabase {
  return gateTransactionMethod({
    database: input.database,
    methodName: "execute",
    createMethodWrapper: () => {
      let executeCount = 0;
      return (original, transaction) =>
        async (...args: unknown[]) => {
          const result = await original.apply(transaction, args);
          executeCount += 1;
          if (executeCount === input.occurrence) {
            input.reached();
            await input.release;
          }
          return result;
        };
    },
  });
}
