import { expect } from "bun:test";
import {
  authorUserDeviceState,
  type UserDeviceChainProgress,
  type UserDeviceDescriptor,
  type UserDeviceKeys,
  type UserDeviceStateBundle,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { signUserDeviceState } from "@tearleads/crypto/user-device-state-test-fixtures";
import type { TestUser } from "@tearleads/test-utils";
import { fetchUserDeviceChain } from "../api";

function userDeviceIdentity(user: TestUser) {
  return {
    rootRecoveryPublicKey: user.kem.publicKey,
    rootSigningPublicKey: user.signing.signingPublicKey,
    userId: user.userId,
  };
}

export async function loadVerifiedUserDeviceChain(
  user: TestUser,
): Promise<UserDeviceChainProgress> {
  const res = await fetchUserDeviceChain(user.userId, user.token);
  expect(res.status).toBe(200);
  const { links } = (await res.json()) as { links: UserDeviceStateLink[] };
  const verified = await verifyUserDeviceChain({
    identity: userDeviceIdentity(user),
    links,
  });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

interface AddDeviceSpec {
  readonly descriptor?: UserDeviceDescriptor | null | undefined;
  readonly device: UserDeviceKeys;
  readonly label?: string | null | undefined;
}

export function authorUserDeviceTransition(input: {
  readonly addDevices?: readonly (UserDeviceKeys | AddDeviceSpec)[] | undefined;
  readonly keyEpochSecrets?: readonly Uint8Array[] | undefined;
  readonly progress: UserDeviceChainProgress;
  readonly removeDeviceIds?: readonly string[] | undefined;
  readonly signedAt?: string | undefined;
  readonly signer: "root" | UserDeviceKeys;
  readonly user: TestUser;
}) {
  const addDevices = (input.addDevices ?? []).map((entry) => {
    const device = "device" in entry ? entry.device : entry;
    const descriptor = "device" in entry ? (entry.descriptor ?? null) : null;
    const label = "device" in entry ? (entry.label ?? null) : null;
    return {
      descriptor,
      deviceId: device.deviceId,
      encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
      label,
      signingPublicKey: device.signingKeyPair.signingPublicKey,
    };
  });
  const signer =
    input.signer === "root"
      ? ({
          kind: "root",
          signingPrivateKey: input.user.signing.signingPrivateKey,
        } as const)
      : ({
          deviceId: input.signer.deviceId,
          kind: "device",
          signingPrivateKey: input.signer.signingKeyPair.signingPrivateKey,
        } as const);
  return authorUserDeviceState({
    addDevices,
    identity: userDeviceIdentity(input.user),
    keyEpochSecrets: input.keyEpochSecrets ?? [input.user.userKeyEpochSecret],
    progress: input.progress,
    removeDeviceIds: input.removeDeviceIds ?? [],
    signedAt: input.signedAt ?? new Date().toISOString(),
    signer,
  });
}

export async function expectDeviceStateCommitHead(
  response: Response,
  expected: {
    readonly stateHash: string | undefined;
    readonly userId: string;
    readonly version: number;
  },
): Promise<void> {
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ head: expected });
}

export async function signForgedDeviceStateBundle(
  baseBundle: UserDeviceStateBundle,
  overrides: {
    readonly signerDeviceId: string | null;
    readonly signerKeyFingerprint: string;
    readonly signerKind: "device" | "root";
  },
  signingPrivateKey: Uint8Array,
): Promise<UserDeviceStateBundle> {
  const { signature: _sig, ...unsigned } = baseBundle.link.state;
  return {
    ...baseBundle,
    link: {
      ...baseBundle.link,
      state: await signUserDeviceState(
        {
          ...unsigned,
          ...overrides,
        },
        signingPrivateKey,
      ),
    },
  };
}
