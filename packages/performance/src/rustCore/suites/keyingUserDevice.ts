import {
  verifyUserDeviceChain,
  verifyUserDeviceHeadArtifacts,
  verifyUserDeviceStateBundle,
} from "@tearleads/crypto";
import { createRotatedUserDeviceChain } from "@tearleads/crypto/user-device-state-test-fixtures";
import { type BenchmarkSuite, crossCheck, type OperationSpec } from "../suite";
import { clearVerifiedSignatureCaches } from "./signatureCaches";

async function prepare(): Promise<readonly OperationSpec[]> {
  // Two devices from genesis, then a key rotation one of them signed.
  const { chain, previous, rotated } = await createRotatedUserDeviceChain();
  const chainInput = { identity: chain.identity, links: chain.links };
  const bundleInput = {
    identity: chain.identity,
    progress: previous,
    bundle: rotated.bundle,
  };
  const headArtifacts = {
    progress: chain.verified,
    keyEnvelopes: rotated.bundle.keyEnvelopes,
    sealedUserKeyring: rotated.bundle.sealedUserKeyring,
  };

  const verifiedChain = await verifyUserDeviceChain(chainInput);
  const verifiedBundle = await verifyUserDeviceStateBundle(bundleInput);
  const verifiedArtifacts = await verifyUserDeviceHeadArtifacts(headArtifacts);
  if (!verifiedChain.ok) throw verifiedChain.error;
  if (!verifiedBundle.ok) throw verifiedBundle.error;
  if (!verifiedArtifacts.ok) throw verifiedArtifacts.error;
  crossCheck(
    !(
      await verifyUserDeviceChain({
        identity: chain.identity,
        links: chain.links.slice(1),
      })
    ).ok &&
      !(await verifyUserDeviceStateBundle({ ...bundleInput, progress: null }))
        .ok &&
      !(
        await verifyUserDeviceHeadArtifacts({
          ...headArtifacts,
          keyEnvelopes: [],
        })
      ).ok,
    "a user device state verifier accepts an artifact it should refuse",
  );

  return [
    {
      id: "keying-user-device.verify-chain",
      group: "Device chain",
      label: "Verify a device chain (genesis + rotation, first sight)",
      iterationsPerSample: 60,
      activeBackend: "js",
      runActive: async () => {
        clearVerifiedSignatureCaches();
        if (!(await verifyUserDeviceChain(chainInput)).ok) {
          throw new Error("user device chain refused");
        }
      },
    },
    {
      id: "keying-user-device.verify-state-bundle",
      group: "Device state",
      label: "Verify a device state bundle (rotation, first sight)",
      iterationsPerSample: 90,
      activeBackend: "js",
      runActive: async () => {
        clearVerifiedSignatureCaches();
        if (!(await verifyUserDeviceStateBundle(bundleInput)).ok) {
          throw new Error("user device state bundle refused");
        }
      },
    },
    {
      id: "keying-user-device.verify-head-artifacts",
      group: "Device state",
      label: "Verify the head's key envelopes and keyring",
      iterationsPerSample: 900,
      activeBackend: "js",
      runActive: async () => {
        if (!(await verifyUserDeviceHeadArtifacts(headArtifacts)).ok) {
          throw new Error("user device head artifacts refused");
        }
      },
    },
  ];
}

/** Slice 3D: user device chains, state bundles, and their key artifacts. */
export const keyingUserDeviceSuite: BenchmarkSuite = {
  id: "keying-user-device",
  label: "User device state verification",
  prepare,
};
