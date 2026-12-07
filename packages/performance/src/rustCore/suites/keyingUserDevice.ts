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

type Progress = RotatedChain["previous"];

/** A verified state as the core takes one: trusted evidence. */
function stateValue(state: Progress["head"]) {
  return {
    ...state,
    prevStateHash: state.prevStateHash ?? undefined,
    sealedUserKeyringHash: state.sealedUserKeyringHash ?? undefined,
    signerDeviceId: state.signerDeviceId ?? undefined,
    devices: state.devices.map((device) => ({
      ...device,
      encryptedLabel: device.encryptedLabel ?? undefined,
      encryptedDescriptor: device.encryptedDescriptor ?? undefined,
    })),
  };
}

/** A verified chain as the core takes one, with its devices' signing keys. */
function chainView(progress: Progress) {
  return {
    userId: progress.userId,
    rootSigningKeyFingerprint: progress.rootSigningKeyFingerprint,
    rootRecoveryKeyFingerprint: progress.rootRecoveryKeyFingerprint,
    headVersion: progress.head.version,
    headKeyEpoch: progress.head.keyEpoch,
    headUserEncryptionKeyFingerprint:
      progress.head.userEncryptionKeyFingerprint,
    headStateHash: progress.stateHashes.at(-1),
    devices: progress.devices.map((device) => ({
      deviceId: device.deviceId,
      signingKeyFingerprint: device.signingKeyFingerprint,
      encapsulationKeyFingerprint: device.encapsulationKeyFingerprint,
      addedAt: device.addedAt,
      active: device.removedVersion === null,
      signingKey: {
        case: "signingPublicKey" as const,
        value: new Uint8Array(Buffer.from(device.signingPublicKey, "base64")),
      },
    })),
    keyEpochFingerprints: progress.keyEpochs.map(
      (epoch) => epoch.userEncryptionKeyFingerprint,
    ),
  };
}

/** The bundle and the head's artifacts as they cross into the core. */
function coreRequests({
  chain,
  previous,
  rotated,
}: Pick<RotatedChain, "chain" | "previous" | "rotated">) {
  const parts = {
    keyEnvelopes: artifact(rotated.bundle.keyEnvelopes),
    sealedUserKeyring: artifact(rotated.bundle.sealedUserKeyring),
  };
  const bundleRequest = {
    userId: chain.identity.userId,
    rootSigningPublicKey: chain.identity.rootSigningPublicKey,
    rootRecoveryPublicKey: chain.identity.rootRecoveryPublicKey,
    progress: chainView(previous),
    bundle: artifact({
      link: null,
      keyEnvelopes: null,
      sealedUserKeyring: null,
    }),
    link: artifact(rotated.bundle.link),
    ...parts,
  };
  const headRequest = { head: stateValue(chain.verified.head), ...parts };
  return { bundleRequest, headRequest };
}

/** Verifying a bundle and a head's artifacts, on both arms. */
async function stateOperations(
  context: SuiteContext,
  { chain, previous, rotated }: RotatedChain,
): Promise<readonly OperationSpec[]> {
  const core = createUserDeviceStateServiceClient(context.transport);
  const pqc = createPqcServiceClient(context.transport);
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
  const { bundleRequest, headRequest } = coreRequests({
    chain,
    previous,
    rotated,
  });
  const bundleInCore = (request: typeof bundleRequest): boolean => {
    const { obligations, outcome } = core.verifyUserDeviceStateBundle(request);
    const [signature] = obligations;
    return (
      outcome.case === "value" &&
      signature !== undefined &&
      pqc.mlDsa87Verify({
        signature: signature.signature,
        message: signature.message,
        publicKey: signature.publicKey,
      }).valid
    );
  };
  const headInCore = (request: typeof headRequest): boolean =>
    core.verifyUserDeviceHeadArtifacts(request).outcome.case === "value";

  const verifiedBundle = await verifyUserDeviceStateBundle(bundleInput);
  const verifiedArtifacts = await verifyUserDeviceHeadArtifacts(headArtifacts);
  if (!verifiedBundle.ok) throw verifiedBundle.error;
  if (!verifiedArtifacts.ok) throw verifiedArtifacts.error;
  crossCheck(
    bundleInCore(bundleRequest) &&
      headInCore(headRequest) &&
      !bundleInCore({ ...bundleRequest, keyEnvelopes: artifact([]) }) &&
      !headInCore({ ...headRequest, keyEnvelopes: artifact([]) }) &&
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
      id: "keying-user-device.verify-state-bundle",
      group: "Device state",
      label: "Verify a device state bundle (rotation, first sight)",
      iterationsPerSample: 90,
      activeBackend: "rust-wasm",
      runActive: async () => {
        clearVerifiedSignatureCaches();
        if (!(await verifyUserDeviceStateBundle(bundleInput)).ok) {
          throw new Error("user device state bundle refused");
        }
      },
      runRust: () => {
        if (!bundleInCore(bundleRequest)) {
          throw new Error("user device state bundle refused");
        }
      },
    },
    {
      id: "keying-user-device.verify-head-artifacts",
      group: "Device state",
      label: "Verify the head's key envelopes and keyring",
      iterationsPerSample: 900,
      activeBackend: "rust-wasm",
      runActive: async () => {
        if (!(await verifyUserDeviceHeadArtifacts(headArtifacts)).ok) {
          throw new Error("user device head artifacts refused");
        }
      },
      runRust: () => {
        if (!headInCore(headRequest)) {
          throw new Error("user device head artifacts refused");
        }
      },
    },
  ];
}

async function prepare(
  context: SuiteContext,
): Promise<readonly OperationSpec[]> {
  // Two devices from genesis, then a key rotation one of them signed.
  const rotated = await createRotatedUserDeviceChain();
  return [
    await chainOperation(context, rotated.chain),
    ...(await stateOperations(context, rotated)),
  ];
}

/** Slice 3D: user device chains, state bundles, and their key artifacts. */
export const keyingUserDeviceSuite: BenchmarkSuite = {
  id: "keying-user-device",
  label: "User device state verification",
  prepare,
};
