export const TRANSPARENCY_TEST_LOG_KEY_FP = "1".repeat(64);
export const TRANSPARENCY_TEST_ISSUED_AT = "2026-12-29T00:00:00.000Z";

export function makeSignedTestCheckpoint(
  logId: string,
  treeSize: number,
  logRoot: string,
) {
  return {
    c2spNoteSignature: "c2sp-sig",
    issuedAt: TRANSPARENCY_TEST_ISSUED_AT,
    logId,
    logKeyFingerprint: TRANSPARENCY_TEST_LOG_KEY_FP,
    logRoot,
    mapRoot: null,
    signature: "ml-dsa-sig",
    treeSize,
    version: 1 as const,
    witnessCosignatures: [
      {
        algorithm: "ed25519-cosignature-v1" as const,
        signature: "witness-sig",
        timestampUnixSeconds: 1_798_502_400,
        witnessId: "witness.example/prod",
      },
    ],
  };
}

export function encodedTransparencyLogPath(
  logId: string,
  suffix: string,
): string {
  return `/transparency/logs/${encodeURIComponent(logId)}${suffix}`;
}
