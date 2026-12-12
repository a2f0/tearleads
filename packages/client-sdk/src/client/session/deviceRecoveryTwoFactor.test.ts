import { describe, expect, test } from "bun:test";
import { type ApiClient, TwoFactorLoginError } from "@tearleads/api-client";
import {
  createUserKeyEpochSecret,
  generateUserDeviceKeys,
  KeyingVerificationError,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { recoverUserDeviceWithSeedPhrase } from "./deviceRecovery";
import {
  authenticatedAs,
  createChainServer,
  createDeviceBackedIdentity,
  createRecoveryAccount,
  recoveryDependencies,
  seedLocalEnrollment,
  seedPhraseFromByte,
  signedOutSession,
} from "./deviceRecovery.testFixtures";

describe("recoverUserDeviceWithSeedPhrase with 2FA", () => {
  test("completes 2FA cold recovery with rememberDevice=false without stranding deviceAuth or persisting the device token", async () => {
    const { close, execSql } = await createTestExecSql("recovery-2fa");
    try {
      const account = await createRecoveryAccount(
        0x73,
        "33333333-3333-4333-8333-333333333333",
      );
      const { userId } = account;
      const genesis = await account.author({
        addDevices: [generateUserDeviceKeys()],
        keyEpochSecrets: [createUserKeyEpochSecret()],
        progress: null,
        signedAt: "2026-12-04T06:00:00.000Z",
      });
      const server = createChainServer(account, genesis, [genesis.bundle.link]);
      const authRequests: unknown[] = [];
      let committedTwoFactorDeviceToken: string | undefined;

      const api = {
        ...server.api,
        authenticate: async (
          _fp: string,
          _key: Uint8Array,
          secondFactor?: {
            twoFactor?: {
              code: string;
              method: string;
              rememberDevice: boolean;
              singleUseDeviceToken?: boolean;
            };
            twoFactorDeviceToken?: string;
          },
        ) => {
          authRequests.push(secondFactor ?? {});
          if (secondFactor?.twoFactor?.code === "123456") {
            return {
              ...authenticatedAs(userId, "root-2fa-token"),
              twoFactorDeviceToken:
                secondFactor.twoFactor.rememberDevice ||
                secondFactor.twoFactor.singleUseDeviceToken
                  ? "ephemeral-2fa-device-token"
                  : undefined,
            };
          }
          if (
            secondFactor?.twoFactorDeviceToken === "ephemeral-2fa-device-token"
          ) {
            return authenticatedAs(userId, "device-2fa-token", "ws-2");
          }
          throw new TwoFactorLoginError("two_factor_required");
        },
      } as unknown as ApiClient;

      const deps = recoveryDependencies(execSql, {
        api,
        commitAuthenticatedSession: async (commitInput) => {
          committedTwoFactorDeviceToken =
            commitInput.authentication.twoFactorDeviceToken;
        },
        identity: createDeviceBackedIdentity(),
      });

      // Without 2FA code, fails BEFORE committing anything to the chain.
      await expect(
        recoverUserDeviceWithSeedPhrase(deps, account.seedPhrase, {
          removeOtherDevices: true,
        }),
      ).rejects.toThrow(TwoFactorLoginError);
      expect(server.links).toHaveLength(1);

      // With rememberDevice=false, recovery succeeds and does not persist token.
      const outcome = await recoverUserDeviceWithSeedPhrase(
        deps,
        account.seedPhrase,
        {
          removeOtherDevices: true,
          twoFactor: { code: "123456", method: "totp", rememberDevice: false },
        },
      );
      expect(outcome.status).toBe("recovered");
      expect(committedTwoFactorDeviceToken).toBeUndefined();
      expect(server.state.revocations).toContain("root-2fa-token");
      expect(authRequests.at(-2)).toEqual({
        twoFactor: {
          code: "123456",
          method: "totp",
          rememberDevice: false,
          singleUseDeviceToken: true,
        },
      });
      expect(authRequests.at(-1)).toEqual({
        twoFactorDeviceToken: "ephemeral-2fa-device-token",
      });
    } finally {
      close();
    }
  });

  test("revokes temporary root token and restores previous auth token when recovered device sign-in returns null", async () => {
    const { close, execSql } = await createTestExecSql("device-recovery-null");
    try {
      const userId = "66666666-6666-4666-8666-666666666666";
      const revokedTokens: string[] = [];
      const setAuthTokens: Array<string | null> = [];
      let authCalls = 0;
      const api = {
        authenticate: async () => {
          authCalls += 1;
          return authCalls === 1
            ? authenticatedAs(userId, "root-temp-token")
            : null;
        },
        commitUserDeviceStateResult: async (bundle: {
          readonly link: {
            readonly state: {
              readonly stateHash: string;
              readonly userId: string;
              readonly version: number;
            };
          };
        }) => ({
          data: {
            head: {
              stateHash: bundle.link.state.stateHash,
              userId: bundle.link.state.userId,
              version: bundle.link.state.version,
            },
          },
          ok: true as const,
          status: 200,
        }),
        getUserDeviceChainResult: async () => ({
          data: { head: null, links: [] },
          ok: true as const,
          status: 200,
        }),
        logout: async (token?: string) => {
          if (token) revokedTokens.push(token);
          return { message: "ok" };
        },
        setAuthToken: (token: string | null) => {
          setAuthTokens.push(token);
        },
      } as unknown as ApiClient;

      const outcome = await recoverUserDeviceWithSeedPhrase(
        recoveryDependencies(execSql, {
          api,
          session: () => signedOutSession("prior-session-token"),
        }),
        seedPhraseFromByte(0x55),
      );
      expect(outcome.status).toBe("unavailable");
      expect(revokedTokens).toEqual(["root-temp-token"]);
      expect(setAuthTokens).toEqual(["root-temp-token", "prior-session-token"]);
    } finally {
      close();
    }
  });

  test("rejects a rolled-back pre-removal chain prefix during cold recovery", async () => {
    const { close, execSql } = await createTestExecSql(
      "device-recovery-rollback",
    );
    try {
      const account = await createRecoveryAccount(
        0x77,
        "77777777-7777-4777-8777-777777777777",
      );
      const oldDevice = generateUserDeviceKeys();
      const epoch1 = createUserKeyEpochSecret();
      const v1 = await account.author({
        addDevices: [oldDevice],
        keyEpochSecrets: [epoch1],
        progress: null,
        signedAt: "2026-12-04T06:00:00.000Z",
      });
      await seedLocalEnrollment(execSql, account, {
        device: oldDevice,
        epochSecret: epoch1,
        progress: v1.progress,
        removed: true,
      });
      // Dishonest server replays v1 (where oldDevice is still active) instead
      // of serving the later removal state.
      const server = createChainServer(account, v1, [v1.bundle.link], {
        refuseCommit: "must not commit on rollback",
      });

      await expect(
        recoverUserDeviceWithSeedPhrase(
          recoveryDependencies(execSql, {
            api: {
              ...server.api,
              authenticate: async () =>
                authenticatedAs(account.userId, "root-temp-token"),
            } as unknown as ApiClient,
          }),
          account.seedPhrase,
          { removeOtherDevices: true },
        ),
      ).rejects.toThrow(KeyingVerificationError);
      expect(server.state.commits).toBe(0);
      // The rollback is refused before any key material is fetched.
      expect(server.state.keyReads).toBe(0);
    } finally {
      close();
    }
  });
});
