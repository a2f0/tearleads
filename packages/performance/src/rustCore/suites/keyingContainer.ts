import {
  type ContainerKeyingServiceClient,
  createContainerKeyingServiceClient,
  createPqcClient,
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
import {
  accepted,
  artifact,
  firstSight,
  obligationHolds,
  refused,
  verifyOperation,
  WRONG_HASH,
} from "./verification";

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

type KekStateInput = Awaited<ReturnType<typeof kekStateInput>>;

/**
 * A root's key state through `@tearleads/core` directly: one call reads the
 * key epoch and its wraps and holds them to the container's manifest, which
 * crosses as the fields of it the verifier reads. Returns the hash of the
 * recipient targets, or null for a state that is refused.
 */
function verifyKekStateInCore(
  keying: ContainerKeyingServiceClient,
  { containerManifest, keyEpoch, userRecipientKeys, wraps }: KekStateInput,
): string | null {
  const { event, manifestHash, state } = containerManifest;
  const { outcome } = keying.verifyContainerKekState({
    keyEpoch: artifact(keyEpoch),
    wraps: artifact(wraps),
    userRecipientKeys: artifact(userRecipientKeys),
    evidence: artifact({
      containerManifest: {
        manifestHash,
        containerId: state.containerId,
        containerKeyEpochId: state.containerKeyEpochId,
        epoch: state.epoch,
        parentContainerId: state.parentContainerId,
        creation: {
          eventType: event.event.eventType,
          eventHash: event.eventHash,
          organizationId: state.organizationId,
          parentContainerId: state.parentContainerId,
          parentManifestHash: state.parentManifestHash,
          dependencyManifestHashes: event.event.dependencyManifestHashes,
        },
        recipients: {
          directGrants: state.directGrants.map((grant) => [
            grant.subjectType,
            grant.subjectId,
          ]),
          principals: [],
          userDeviceHeads: state.referencedUserDeviceHeads,
        },
      },
      parentKekState: null,
      hasParentHistory: false,
      allowHistoricalParentEpoch: false,
    }),
    containerKeyPublicKey: state.containerKeyPublicKey ?? undefined,
  });
  if (outcome.case !== "value") return null;
  const answer: { keyTargetHash?: unknown } = JSON.parse(outcome.value);
  return typeof answer.keyTargetHash === "string" ? answer.keyTargetHash : null;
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
    event: artifact(event),
    bodySource: { case: "body", value: artifact(body) },
    signerPublicKey,
  });
  const [obligation] = obligations;
  if (outcome.case !== "value" || !obligation || obligations.length !== 1) {
    return null;
  }
  return obligationHolds(pqc, obligation)
    ? bytesToHex(outcome.value.eventHash)
    : null;
}

type AccessManifestInput = Parameters<typeof verifyContainerAccessManifest>[0];

/**
 * The manifest of a root's `container.create` through `@tearleads/core`
 * directly: one call reads the event's body, derives the state and its
 * manifest, and holds the manifest as received to the expected hash.
 * Returns the manifest's hash, or null for one that is refused.
 */
function verifyAccessManifestInCore(
  keying: ContainerKeyingServiceClient,
  { event, expectedManifestHash, manifest }: AccessManifestInput,
): string | null {
  const { outcome } = keying.verifyContainerAccessManifest({
    body: artifact(event.body),
    event: artifact({ eventHash: event.eventHash, event: event.event }),
    previousManifest: artifact(null),
    expectedManifestHash: {
      value: { case: "text", value: expectedManifestHash },
    },
    manifest: artifact(manifest),
  });
  return outcome.case === "value" ? outcome.value.manifestHash : null;
}

/** Holds the core's verification of a manifest to this package's. */
function crossCheckAccessManifest(
  keying: ContainerKeyingServiceClient,
  accessManifest: AccessManifestInput,
  manifestHash: string,
): void {
  crossCheck(
    verifyAccessManifestInCore(keying, accessManifest) === manifestHash &&
      verifyAccessManifestInCore(keying, {
        ...accessManifest,
        expectedManifestHash: WRONG_HASH,
      }) === null,
    "the core does not verify a container access manifest as @tearleads/crypto does",
  );
}

async function prepare({
  transport,
}: SuiteContext): Promise<readonly OperationSpec[]> {
  const keying = createContainerKeyingServiceClient(transport);
  const pqc = createPqcClient(transport);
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

  const wrongEvent = { ...accessEvent, body: { action: "revoke" } };
  const wrongKekState = { ...kekState, wraps: [] };

  const verifiedEvent = await accepted(verifySignedAccessEvent(accessEvent));
  const verifiedManifest = await accepted(
    verifyContainerAccessManifest(accessManifest),
  );
  const verifiedKekState = await accepted(verifyContainerKekState(kekState));
  crossCheck(
    verifyAccessEventInCore(keying, pqc, accessEvent) ===
      verifiedEvent.eventHash &&
      verifyAccessEventInCore(keying, pqc, wrongEvent) === null,
    "the core does not verify an access event as @tearleads/crypto does",
  );
  crossCheckAccessManifest(
    keying,
    accessManifest,
    verifiedManifest.manifestHash,
  );
  crossCheck(
    verifyKekStateInCore(keying, kekState) === verifiedKekState.keyTargetHash &&
      verifyKekStateInCore(keying, wrongKekState) === null,
    "the core does not verify a container KEK state as @tearleads/crypto does",
  );
  crossCheck(
    (await refused(verifySignedAccessEvent(wrongEvent))) &&
      (await refused(
        verifyContainerAccessManifest({
          ...accessManifest,
          expectedManifestHash: WRONG_HASH,
        }),
      )) &&
      (await refused(verifyContainerKekState(wrongKekState))),
    "a container keying verifier accepts an artifact it should refuse",
  );

  return [
    verifyOperation({
      id: "keying-container.verify-access-event",
      group: "Access events",
      label: "Verify a signed access event (first sight)",
      iterationsPerSample: 120,
      subject: "access event",
      verify: firstSight(() => verifySignedAccessEvent(accessEvent)),
      acceptedByCore: () =>
        verifyAccessEventInCore(keying, pqc, accessEvent) !== null,
    }),
    verifyOperation({
      id: "keying-container.verify-access-manifest",
      group: "Container access",
      label: "Verify a container access manifest",
      iterationsPerSample: 240,
      subject: "container access manifest",
      verify: () => verifyContainerAccessManifest(accessManifest),
      acceptedByCore: () =>
        verifyAccessManifestInCore(keying, accessManifest) !== null,
    }),
    verifyOperation({
      id: "keying-container.verify-kek-state",
      group: "Container KEK",
      label: "Verify a container KEK state (2 user wraps)",
      iterationsPerSample: 600,
      subject: "container KEK state",
      verify: () => verifyContainerKekState(kekState),
      acceptedByCore: () => verifyKekStateInCore(keying, kekState) !== null,
    }),
  ];
}

/** Slice 3B: access events, container access manifests, and container KEKs. */
export const keyingContainerSuite: BenchmarkSuite = {
  id: "keying-container",
  label: "Container keying verification",
  prepare,
};
