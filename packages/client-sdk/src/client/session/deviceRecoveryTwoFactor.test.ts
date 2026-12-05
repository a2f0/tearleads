import { describe, expect, test } from "bun:test";
import { type ApiClient, TwoFactorLoginError } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  createIdentitySeedPhraseFromEntropy,
  createUserKeyEpochSecret,
  generateIdentityKeyPairsFromSeedPhrase,
  generateUserDeviceKeys,
  KeyingVerificationError,
  userDeviceStateCheckpoint,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { saveUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import { recoverUserDeviceWithSeedPhrase } from "./deviceRecovery";
import type { Session } from "./sessionTypes";

describe("recoverUserDeviceWithSeedPhrase with 2FA", () => {
  test("completes 2FA cold recovery with rememberDevice=false without stranding deviceAuth or persisting the device token", async () => {
    const { close, execSql } = await createTestExecSql("recovery-2fa");
    try {
      const seedPhrase = createIdentitySeedPhraseFromEntropy(
        new Uint8Array(32).fill(0x73),
      );
      const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
      const userId = "33333333-3333-4333-8333-333333333333";
      const trustDomain = "https://api.example.test";
      const oldDevice = generateUserDeviceKeys();
      const genesis = await authorUserDeviceState({
        addDevices: [
          {
            deviceId: oldDevice.deviceId,
            encapsulationPublicKey: oldDevice.encapsulationKeyPair.publicKey,
            descriptor: null,
            label: null,
            signingPublicKey: oldDevice.signingKeyPair.signingPublicKey,
          },
        ],
        identity: {
          rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
          rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
          userId,
        },
        keyEpochSecrets: [createUserKeyEpochSecret()],
        progress: null,
        removeDeviceIds: [],
        signedAt: "2026-12-04T06:00:00.000Z",
        signer: {
          kind: "root",
          signingPrivateKey: derived.signingKeyPair.signingPrivateKey,
        },
      });
      const chainLinks = [genesis.bundle.link];
      let latestBundle = genesis.bundle;
      let latestProgress = genesis.progress;
      const rootIdentity = {
        rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
        rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
        userId,
      };
      const authRequests: unknown[] = [];
      let committedTwoFactorDeviceToken: string | undefined;
      const revocations: string[] = [];
      const snapshotRef = {
        current: {
          encapsulationKeyPair: null,
          rootIdentity: null as {
            encapsulationPublicKey: Uint8Array;
            signingFingerprint: string;
            signingPublicKey: Uint8Array;
          } | null,
          seedPhrase: null,
          signingFingerprint: null as string | null,
          signingKeyPair: null,
        },
      };

      const api = {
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
              authenticated: true,
              isRoot: false,
              organizationId: "org-1",
              rootContainerId: "root-1",
              token: "root-2fa-token",
              twoFactorDeviceToken:
                secondFactor.twoFactor.rememberDevice ||
                secondFactor.twoFactor.singleUseDeviceToken
                  ? "ephemeral-2fa-device-token"
                  : undefined,
              userId,
              wsTicket: "ws-1",
            };
          }
          if (
            secondFactor?.twoFactorDeviceToken === "ephemeral-2fa-device-token"
          ) {
            return {
              authenticated: true,
              isRoot: false,
              organizationId: "org-1",
              rootContainerId: "root-1",
              token: "device-2fa-token",
              userId,
              wsTicket: "ws-2",
            };
          }
          throw new TwoFactorLoginError("two_factor_required");
        },
        commitUserDeviceStateResult: async (bundle: typeof latestBundle) => {
          latestBundle = bundle;
          chainLinks.push(bundle.link);
          const verified = await verifyUserDeviceChain({
            identity: rootIdentity,
            links: chainLinks,
          });
          if (!verified.ok) throw verified.error;
          latestProgress = verified.value;
          const nextHash = userDeviceStateCheckpoint(latestProgress).stateHash;
          return {
            data: {
              head: {
                stateHash: nextHash,
                userId,
                version: bundle.link.state.version,
              },
            },
            ok: true as const,
            status: 200,
          };
        },
        getUserDeviceChainResult: async () => {
          const cp = userDeviceStateCheckpoint(latestProgress);
          return {
            data: {
              head: { stateHash: cp.stateHash, userId, version: cp.version },
              links: [...chainLinks],
            },
            ok: true as const,
            status: 200,
          };
        },
        getUserDeviceKeysResult: async () => {
          const cp = userDeviceStateCheckpoint(latestProgress);
          return {
            data: {
              head: { stateHash: cp.stateHash, userId, version: cp.version },
              keyEnvelopes: latestBundle.keyEnvelopes,
              sealedUserKeyring: latestBundle.sealedUserKeyring,
            },
            ok: true as const,
            status: 200,
          };
        },
        logout: async (token?: string) => {
          if (token) revocations.push(token);
          return { message: "ok" };
        },
        setAuthToken: () => undefined,
      } as unknown as ApiClient;

      const deps = {
        api,
        commitAuthenticatedSession: async (commitInput: {
          authentication: { twoFactorDeviceToken?: string | undefined };
        }) => {
          committedTwoFactorDeviceToken =
            commitInput.authentication.twoFactorDeviceToken;
        },
        database: { execSql, id: "db-1", status: "ready" as const },
        identity: {
          destroy: () => undefined,
          setDeviceBackedIdentity: async (ri: {
            encapsulationPublicKey: Uint8Array;
            signingFingerprint: string;
            signingPublicKey: Uint8Array;
          }) => {
            snapshotRef.current = {
              encapsulationKeyPair: null,
              rootIdentity: ri,
              seedPhrase: null,
              signingFingerprint: ri.signingFingerprint,
              signingKeyPair: null,
            };
            return snapshotRef.current;
          },
          get snapshot() {
            return snapshotRef.current;
          },
        },
        identityTrustDomain: trustDomain,
        pinLocalUserIdentity: async () => undefined,
        reportSecurityIncident: async () => undefined,
        session: () =>
          ({
            authToken: null,
            organizationId: null,
            snapshot: { twoFactorDeviceToken: null },
            userId: null,
          }) as unknown as Session,
      };

      // Without 2FA code, fails BEFORE committing anything to the chain.
      await expect(
        recoverUserDeviceWithSeedPhrase(deps, seedPhrase, {
          removeOtherDevices: true,
        }),
      ).rejects.toThrow(TwoFactorLoginError);
      expect(chainLinks).toHaveLength(1);

      // With rememberDevice=false, recovery succeeds and does not persist token.
      const outcome = await recoverUserDeviceWithSeedPhrase(deps, seedPhrase, {
        removeOtherDevices: true,
        twoFactor: { code: "123456", method: "totp", rememberDevice: false },
      });
      expect(outcome.status).toBe("recovered");
      expect(committedTwoFactorDeviceToken).toBeUndefined();
      expect(revocations).toContain("root-2fa-token");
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
      const seedPhrase = createIdentitySeedPhraseFromEntropy(
        new Uint8Array(32).fill(0x55),
      );
      const userId = "66666666-6666-4666-8666-666666666666";
      const trustDomain = "https://api.example.test";
      const revokedTokens: string[] = [];
      const setAuthTokens: Array<string | null> = [];
      let authCalls = 0;
      const api = {
        authenticate: async () => {
          authCalls += 1;
          if (authCalls === 1) {
            return {
              authenticated: true,
              isRoot: false,
              organizationId: "org-1",
              rootContainerId: "root-1",
              token: "root-temp-token",
              userId,
              wsTicket: "ws-1",
            };
          }
          return null;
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
        {
          api,
          commitAuthenticatedSession: async () => undefined,
          database: { execSql, id: "db-1", status: "ready" },
          identity: {
            snapshot: {
              encapsulationKeyPair: null,
              rootIdentity: null,
              seedPhrase: null,
              signingFingerprint: null,
              signingKeyPair: null,
            },
          },
          identityTrustDomain: trustDomain,
          pinLocalUserIdentity: async () => undefined,
          reportSecurityIncident: async () => undefined,
          session: () =>
            ({
              authToken: "prior-session-token",
              organizationId: null,
              snapshot: { twoFactorDeviceToken: null },
              userId: null,
            }) as unknown as Session,
        },
        seedPhrase,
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
      const seedPhrase = createIdentitySeedPhraseFromEntropy(
        new Uint8Array(32).fill(0x77),
      );
      const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
      const userId = "77777777-7777-4777-8777-777777777777";
      const trustDomain = "https://api.example.test";
      const oldDevice = generateUserDeviceKeys();
      const epoch1 = createUserKeyEpochSecret();
      const v1 = await authorUserDeviceState({
        addDevices: [
          {
            deviceId: oldDevice.deviceId,
            encapsulationPublicKey: oldDevice.encapsulationKeyPair.publicKey,
            descriptor: null,
            label: null,
            signingPublicKey: oldDevice.signingKeyPair.signingPublicKey,
          },
        ],
        identity: {
          rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
          rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
          userId,
        },
        keyEpochSecrets: [epoch1],
        progress: null,
        removeDeviceIds: [],
        signedAt: "2026-12-04T06:00:00.000Z",
        signer: {
          kind: "root",
          signingPrivateKey: derived.signingKeyPair.signingPrivateKey,
        },
      });
      await saveUserDeviceEnrollment(
        execSql,
        { identityTrustDomain: trustDomain, userId },
        {
          checkpoint: userDeviceStateCheckpoint(v1.progress),
          deviceId: oldDevice.deviceId,
          encapsulationKeyPair: oldDevice.encapsulationKeyPair,
          keyEpochSecrets: [epoch1],
          signingKeyPair: oldDevice.signingKeyPair,
          status: "enrolled",
        },
        () => undefined,
      );
      await saveUserDeviceEnrollment(
        execSql,
        { identityTrustDomain: trustDomain, userId },
        { deviceId: oldDevice.deviceId, status: "removed" },
        () => undefined,
      );
      let commitCalls = 0;
      const cp1 = userDeviceStateCheckpoint(v1.progress);
      // Dishonest server replays v1 (where oldDevice is still active) instead
      // of serving the later removal state.
      const api = {
        authenticate: async () => ({
          authenticated: true,
          isRoot: false,
          organizationId: "org-1",
          rootContainerId: "root-1",
          token: "root-temp-token",
          userId,
          wsTicket: "ws-1",
        }),
        commitUserDeviceStateResult: async () => {
          commitCalls += 1;
          throw new Error("must not commit on rollback");
        },
        getUserDeviceChainResult: async () => ({
          data: {
            head: { stateHash: cp1.stateHash, userId, version: cp1.version },
            links: [v1.bundle.link],
          },
          ok: true as const,
          status: 200,
        }),
        logout: async () => ({ message: "ok" }),
        setAuthToken: () => undefined,
      } as unknown as ApiClient;

      await expect(
        recoverUserDeviceWithSeedPhrase(
          {
            api,
            commitAuthenticatedSession: async () => undefined,
            database: { execSql, id: "db-1", status: "ready" },
            identity: {
              snapshot: {
                encapsulationKeyPair: null,
                rootIdentity: null,
                seedPhrase: null,
                signingFingerprint: null,
                signingKeyPair: null,
              },
            },
            identityTrustDomain: trustDomain,
            pinLocalUserIdentity: async () => undefined,
            reportSecurityIncident: async () => undefined,
            session: () =>
              ({
                authToken: null,
                organizationId: null,
                snapshot: { twoFactorDeviceToken: null },
                userId: null,
              }) as unknown as Session,
          },
          seedPhrase,
          { removeOtherDevices: true },
        ),
      ).rejects.toThrow(KeyingVerificationError);
      expect(commitCalls).toBe(0);
    } finally {
      close();
    }
  });
});
