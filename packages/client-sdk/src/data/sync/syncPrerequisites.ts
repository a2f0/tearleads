export interface SyncRuntimeStatus {
  crypto: {
    encapsulationKeyPair: unknown;
    userEncryptionSecretKeys?: readonly Uint8Array[] | undefined;
  };
  auth: { isAuthenticated: boolean };
  state: { online: boolean };
}

function hasDecryptionKeys(crypto: SyncRuntimeStatus["crypto"]): boolean {
  if (crypto.userEncryptionSecretKeys !== undefined) {
    return crypto.userEncryptionSecretKeys.length > 0;
  }
  return Boolean(crypto.encapsulationKeyPair);
}

export function didRegainSyncPrerequisites<TRuntime extends SyncRuntimeStatus>(
  previousRuntime: TRuntime,
  nextRuntime: TRuntime,
): boolean {
  return (
    (!previousRuntime.state.online && nextRuntime.state.online) ||
    (!previousRuntime.auth.isAuthenticated &&
      nextRuntime.auth.isAuthenticated) ||
    (!hasDecryptionKeys(previousRuntime.crypto) &&
      hasDecryptionKeys(nextRuntime.crypto))
  );
}
