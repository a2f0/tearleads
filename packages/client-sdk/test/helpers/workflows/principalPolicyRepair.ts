import type { PrincipalHistoryProtectionLease } from "../../../src/data/principals/principalHistoryProtection";

export function repairProtectionLease(
  stillCurrent = () => true,
): PrincipalHistoryProtectionLease {
  return async (operation) => {
    const localKey = new Uint8Array(32).fill(7);
    try {
      return await operation({
        protection: { context: "repair-test", localKey },
        stillCurrent,
      });
    } finally {
      localKey.fill(0);
    }
  };
}
