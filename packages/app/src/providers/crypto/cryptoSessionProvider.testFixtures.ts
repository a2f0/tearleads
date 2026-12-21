import { spyOn } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import * as DatabaseProvider from "../db/DatabaseProvider";
import * as EngineProvider from "../engine/EngineProvider";
import * as AppHostConfigProvider from "../host/AppHostConfigProvider";
import * as IdentityProvider from "../identity/IdentityProvider";
import * as LocalKeyringLockProvider from "../local-keyring/LocalKeyringLockProvider";
import * as LogProvider from "../logging/LogProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";

export const TEST_API_BASE_URL = "https://api.example.test";

/**
 * Replaces what `CryptoSessionProvider` reads around itself, with a ready engine
 * behind `client` if there is one. Returns a function for each replacement that
 * undoes it.
 */
export function mockProviderSurroundings(input: {
  readonly client: EngineClient | null;
  readonly database: "idle" | "ready";
  readonly identity: {
    readonly signingFingerprint: string;
    readonly signingKeyPair: object;
  } | null;
  readonly tearleads: ReturnType<typeof TearleadsProvider.useTearleads>;
}): Array<() => void> {
  const { client, database, identity, tearleads } = input;
  const spies = [
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(tearleads),
    spyOn(LogProvider, "useLog").mockReturnValue({
      log: () => undefined,
      logError: () => undefined,
    }),
    spyOn(AppHostConfigProvider, "useAppHostConfig").mockReturnValue({
      apiBaseUrl: TEST_API_BASE_URL,
    } as ReturnType<typeof AppHostConfigProvider.useAppHostConfig>),
    spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
      client: database === "ready" ? {} : null,
      ensureIdentityReady: () => Promise.resolve(),
      status: database,
    } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
    spyOn(EngineProvider, "useOptionalEngineHost").mockReturnValue(
      client
        ? ({
            getHostSnapshot: () => null,
            lifecycleSnapshot: { hasLifecycleOwner: false },
            state: { client, status: "ready" },
          } as unknown as EngineProvider.EngineHostContextValue)
        : null,
    ),
    spyOn(IdentityProvider, "useIdentity").mockReturnValue({
      localIdentities: identity
        ? [{ addedAt: "", signingFingerprint: identity.signingFingerprint }]
        : [],
      signingFingerprint: identity?.signingFingerprint ?? null,
      signingKeyPair: identity?.signingKeyPair ?? null,
    } as unknown as ReturnType<typeof IdentityProvider.useIdentity>),
    spyOn(LocalKeyringLockProvider, "useLocalKeyringLock").mockReturnValue({
      createLocalKeyring: undefined,
      isLocked: true,
    } as ReturnType<typeof LocalKeyringLockProvider.useLocalKeyringLock>),
  ];
  return spies.map((spy) => () => spy.mockRestore());
}
