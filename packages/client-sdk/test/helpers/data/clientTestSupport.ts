import type { Logger } from "../../../src/client/host/logger";
import type { PreparedIdentityChange } from "../../../src/client/identity";

export const quietLogger: {
  log: NonNullable<Logger["log"]>;
  logError: NonNullable<Logger["logError"]>;
} = {
  log: () => undefined,
  logError: () => undefined,
};

export const noIdentityChange = {
  prepareIdentityChange: (): PreparedIdentityChange => ({
    isCurrent: () => true,
    commit: () => undefined,
  }),
};
