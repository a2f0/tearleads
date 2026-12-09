import {
  createTestTrustedUserIdentity,
  type createTestTrustedUserIdentityResolver,
} from "@tearleads/client-sdk/testing";
import {
  authorUserDeviceState,
  toFingerprint,
  type UserDeviceChainProgress,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import { routeApp } from "../../src/routeApp";
import { API_TEST_IDENTITY_TRUST_DOMAIN } from "./policyProjection";

export function trustedResolver(
  ...users: TestUser[]
): ReturnType<typeof createTestTrustedUserIdentityResolver> {
  const usersById = new Map(users.map((user) => [user.userId, user]));
  const resolve: ReturnType<
    typeof createTestTrustedUserIdentityResolver
  > = async (userId: string) => {
    const user = usersById.get(userId);
    if (!user) return null;
    return createTestTrustedUserIdentity({
      encapsulationKeyFingerprint: await toFingerprint(user.kem.publicKey),
      encapsulationPublicKey: user.kem.publicKey,
      identityTrustDomain: API_TEST_IDENTITY_TRUST_DOMAIN,
      signingKeyFingerprint: user.fingerprint,
      signingPublicKey: user.signing.signingPublicKey,
      userId: user.userId,
    });
  };

  const userDeviceChain = async (identity: {
    readonly userId: string;
    readonly signingPublicKey: Uint8Array;
    readonly encapsulationPublicKey: Uint8Array;
  }): Promise<UserDeviceChainProgress | null> => {
    const token =
      usersById.get(identity.userId)?.token ||
      users.find((u) => u.token)?.token;
    if (token) {
      const response = await routeApp.request(
        `/auth/device-states/${identity.userId}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (response.ok) {
        const body = (await response.json()) as {
          links?: readonly UserDeviceStateLink[];
        };
        if (body.links && body.links.length > 0) {
          const verified = await verifyUserDeviceChain({
            identity: {
              userId: identity.userId,
              rootSigningPublicKey: identity.signingPublicKey,
              rootRecoveryPublicKey: identity.encapsulationPublicKey,
            },
            links: body.links,
          });
          if (!verified.ok) throw verified.error;
          return verified.value;
        }
      }
    }
    const localUser = usersById.get(identity.userId);
    if (!localUser) return null;
    const authored = await authorUserDeviceState({
      identity: {
        userId: localUser.userId,
        rootSigningPublicKey: localUser.signing.signingPublicKey,
        rootRecoveryPublicKey: localUser.kem.publicKey,
      },
      progress: null,
      addDevices: [
        {
          deviceId: localUser.device.deviceId,
          signingPublicKey: localUser.device.signingKeyPair.signingPublicKey,
          encapsulationPublicKey:
            localUser.device.encapsulationKeyPair.publicKey,
          label: null,
          descriptor: null,
        },
      ],
      removeDeviceIds: [],
      keyEpochSecrets: [localUser.userKeyEpochSecret],
      signer: {
        kind: "root",
        signingPrivateKey: localUser.signing.signingPrivateKey,
      },
      signedAt: new Date("2026-04-07T00:00:00.000Z").toISOString(),
    });
    return authored.progress;
  };

  return Object.assign(resolve, { userDeviceChain });
}
