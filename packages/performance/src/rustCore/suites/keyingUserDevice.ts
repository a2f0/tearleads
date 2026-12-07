import {
  createPqcServiceClient,
  createUserDeviceStateServiceClient,
} from "@tearleads/core";
import {
  verifyUserDeviceChain,
  verifyUserDeviceHeadArtifacts,
  verifyUserDeviceStateBundle,
} from "@tearleads/crypto";
import { createRotatedUserDeviceChain } from "@tearleads/crypto/user-device-state-test-fixtures";
import {
  type BenchmarkSuite,
  crossCheck,
  type OperationSpec,
  type SuiteContext,
} from "../suite";
import { clearVerifiedSignatureCaches } from "./signatureCaches";

/** An honest artifact as it crosses: its JSON, which needs no note. */
function artifact(value: unknown) {
  return { json: JSON.stringify(value), notes: [] };
}

type RotatedChain = Awaited<ReturnType<typeof createRotatedUserDeviceChain>>;

/** Verifying the whole chain: through `@tearleads/crypto`, and in the core. */
async function chainOperation(
  context: SuiteContext,
  chain: RotatedChain["chain"],
): Promise<OperationSpec> {
  const core = createUserDeviceStateServiceClient(context.transport);
  const pqc = createPqcServiceClient(context.transport);
  const chainInput = { identity: chain.identity, links: chain.links };
  const chainRequest = {
    userId: chain.identity.userId,
    rootSigningPublicKey: chain.identity.rootSigningPublicKey,
    rootRecoveryPublicKey: chain.identity.rootRecoveryPublicKey,
    links: chain.links.map(artifact),
    wholeChain: true,
  };
  // The core reads the chain and names its signatures, which are then
  // verified in the core too, in one batch, as `@tearleads/crypto` does.
  const verifyInCore = (request: typeof chainRequest): boolean => {
    const { obligations, outcome } = core.verifyUserDeviceChain(request);
    return (
      outcome.case === "value" &&
      obligations.length === request.links.length &&
      pqc.mlDsa87VerifyBatch({
        items: obligations.map(({ signature, message, publicKey }) => ({
          signature,
          message,
          publicKey,
        })),
      }).allValid
    );
  };
  const verified = await verifyUserDeviceChain(chainInput);
  if (!verified.ok) throw verified.error;
  const withoutGenesis = { links: chain.links.slice(1) };
  crossCheck(
    verifyInCore(chainRequest) &&
      !verifyInCore({
        ...chainRequest,
        links: withoutGenesis.links.map(artifact),
      }) &&
      !(await verifyUserDeviceChain({ ...chainInput, ...withoutGenesis })).ok,
    "a user device chain verifier accepts a chain it should refuse",
  );
  return {
    id: "keying-user-device.verify-chain",
    group: "Device chain",
    label: "Verify a device chain (genesis + rotation, first sight)",
    iterationsPerSample: 60,
    activeBackend: "rust-wasm",
    runActive: async () => {
      clearVerifiedSignatureCaches();
      if (!(await verifyUserDeviceChain(chainInput)).ok) {
        throw new Error("user device chain refused");
      }
    },
    runRust: () => {
      if (!verifyInCore(chainRequest)) {
        throw new Error("user device chain refused");
      }
    },
  };
}

async function prepare(
  context: SuiteContext,
): Promise<readonly OperationSpec[]> {
  // Two devices from genesis, then a key rotation one of them signed.
  const { chain, previous, rotated } = await createRotatedUserDeviceChain();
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

  const verifiedBundle = await verifyUserDeviceStateBundle(bundleInput);
  const verifiedArtifacts = await verifyUserDeviceHeadArtifacts(headArtifacts);
  if (!verifiedBundle.ok) throw verifiedBundle.error;
  if (!verifiedArtifacts.ok) throw verifiedArtifacts.error;
  crossCheck(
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
    await chainOperation(context, chain),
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
