import {
  type ContainerKeyingServiceClient,
  createContainerKeyingServiceClient,
  createPqcServiceClient,
  type PqcServiceClient,
} from "@tearleads/core";
import {
  bytesToHex,
  containerUserRecipientKeyFromHead,
  verifyContainerAccessManifest,
  verifyContainerKekState,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import { createSignedContainerEvent } from "@tearleads/crypto/access-event-test-fixtures";
import {
  createContainerKeyEpochFixture,
  createContainerKeyWrap,
} from "@tearleads/crypto/container-kek-test-fixtures";
import {
  type BenchmarkSuite,
  crossCheck,
  type OperationSpec,
  type SuiteContext,
} from "../suite";
import { createKeyingScenario } from "./keyingScenario";
import { clearVerifiedSignatureCaches } from "./signatureCaches";

type Scenario = Awaited<ReturnType<typeof createKeyingScenario>>;

async function kekStateInput({ container }: Scenario) {
  const keyEpoch = await createContainerKeyEpochFixture({
    manifest: container,
  });
  const userRecipientKeys = container.state.referencedUserDeviceHeads.map(
    containerUserRecipientKeyFromHead,
  );
  return {
    containerManifest: container,
    keyEpoch,
    userRecipientKeys,
    wraps: await Promise.all(
      userRecipientKeys.map((recipient) =>
        createContainerKeyWrap({
          containerKeyEpochId: keyEpoch.id,
          recipientKind: "user",
          recipientId: recipient.userId,
          recipientKeyEpochId: recipient.recipientKeyEpochId,
          recipientKeyFingerprint: recipient.recipientKeyFingerprint,
          wrapManifestHash: container.manifestHash,
        }),
      ),
    ),
  };
}

interface AccessEventInput {
  readonly body: Awaited<ReturnType<typeof createSignedContainerEvent>>["body"];
  readonly event: Awaited<
    ReturnType<typeof createSignedContainerEvent>
  >["event"];
  readonly signerPublicKey: Uint8Array;
}

/**
 * The event through `@tearleads/core` directly: the service checks its
 * structure, its hashes, and its signer, and names the signature it leaves
 * to its caller, which the core's ML-DSA-87 then verifies. Returns the
 * event's hash, or null for an event that is refused.
 */
function verifyAccessEventInCore(
  keying: ContainerKeyingServiceClient,
  pqc: PqcServiceClient,
  { body, event, signerPublicKey }: AccessEventInput,
): string | null {
  const { obligations, outcome } = keying.verifyAccessEvent({
    event: { json: JSON.stringify(event), notes: [] },
    bodySource: {
      case: "body",
      value: { json: JSON.stringify(body), notes: [] },
    },
    signerPublicKey,
  });
  const [obligation] = obligations;
  if (outcome.case !== "value" || !obligation || obligations.length !== 1) {
    return null;
  }
  const { signature, message, publicKey } = obligation;
  return pqc.mlDsa87Verify({ signature, message, publicKey }).valid
    ? bytesToHex(outcome.value.eventHash)
    : null;
}

async function prepare({
  transport,
}: SuiteContext): Promise<readonly OperationSpec[]> {
  const keying = createContainerKeyingServiceClient(transport);
  const pqc = createPqcServiceClient(transport);
  const scenario = await createKeyingScenario("benchmark-container");
  const signed = await createSignedContainerEvent({});
  const accessEvent = {
    body: signed.body,
    event: signed.event,
    signerPublicKey: signed.signingPublicKey,
  };
  const accessManifest = {
    manifest: scenario.container.manifest,
    expectedManifestHash: scenario.container.manifestHash,
    event: scenario.container.event,
  };
  const kekState = await kekStateInput(scenario);

  const verifiedEvent = await verifySignedAccessEvent(accessEvent);
  const verifiedManifest = await verifyContainerAccessManifest(accessManifest);
  const verifiedKekState = await verifyContainerKekState(kekState);
  if (!verifiedEvent.ok) throw verifiedEvent.error;
  if (!verifiedManifest.ok) throw verifiedManifest.error;
  if (!verifiedKekState.ok) throw verifiedKekState.error;
  crossCheck(
    verifyAccessEventInCore(keying, pqc, accessEvent) ===
      verifiedEvent.value.eventHash &&
      verifyAccessEventInCore(keying, pqc, {
        ...accessEvent,
        body: { action: "revoke" },
      }) === null,
    "the core does not verify an access event as @tearleads/crypto does",
  );
  crossCheck(
    !(
      await verifySignedAccessEvent({
        ...accessEvent,
        body: { action: "revoke" },
      })
    ).ok &&
      !(
        await verifyContainerAccessManifest({
          ...accessManifest,
          expectedManifestHash: "0".repeat(64),
        })
      ).ok &&
      !(await verifyContainerKekState({ ...kekState, wraps: [] })).ok,
    "a container keying verifier accepts an artifact it should refuse",
  );

  return [
    {
      id: "keying-container.verify-access-event",
      group: "Access events",
      label: "Verify a signed access event (first sight)",
      iterationsPerSample: 120,
      activeBackend: "rust-wasm",
      runActive: async () => {
        clearVerifiedSignatureCaches();
        if (!(await verifySignedAccessEvent(accessEvent)).ok) {
          throw new Error("access event refused");
        }
      },
      runRust: () => {
        if (verifyAccessEventInCore(keying, pqc, accessEvent) === null) {
          throw new Error("access event refused");
        }
      },
    },
    {
      id: "keying-container.verify-access-manifest",
      group: "Container access",
      label: "Verify a container access manifest",
      iterationsPerSample: 240,
      activeBackend: "js",
      runActive: async () => {
        if (!(await verifyContainerAccessManifest(accessManifest)).ok) {
          throw new Error("container access manifest refused");
        }
      },
    },
    {
      id: "keying-container.verify-kek-state",
      group: "Container KEK",
      label: "Verify a container KEK state (2 user wraps)",
      iterationsPerSample: 600,
      activeBackend: "js",
      runActive: async () => {
        if (!(await verifyContainerKekState(kekState)).ok) {
          throw new Error("container KEK state refused");
        }
      },
    },
  ];
}

/** Slice 3B: access events, container access manifests, and container KEKs. */
export const keyingContainerSuite: BenchmarkSuite = {
  id: "keying-container",
  label: "Container keying verification",
  prepare,
};
