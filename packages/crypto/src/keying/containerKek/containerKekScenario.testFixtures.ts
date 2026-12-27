import { mock, spyOn } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import { createVerifiedDocumentAccessEvent } from "../access/accessEvent.testFixtures";
import { createContainerManifestFixture } from "../containerAccess/containerAccess.testFixtures";
import {
  type SigningFixture,
  userGrant,
} from "../containerAccess/containerAccessScenario.testFixtures";
import {
  fieldProbeCases,
  PROBES,
} from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { createDocumentLinkSetManifestFixture } from "../documentAccess/documentLinkSetManifest.testFixtures";
import type {
  ContainerAccessLevel,
  ContainerAccessManifestState,
  ContainerDirectGrant,
  ContainerGrantPrincipalHead,
  ContainerKeyWrap,
  ContainerUserRecipientKey,
  VerifiedAccessEvent,
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
  VerifiedDocumentLinkSetManifest,
} from "../index";
import {
  derivePrincipalRecipientKeyEpochId,
  verifyContainerKekState,
} from "../index";
import {
  createContainerKeyEpochFixture,
  createContainerKeyWrap,
} from "./containerKek.testFixtures";
import { computeContainerKekMaterialId } from "./containerKekMaterial";
import { fixtureContainerKekMaterialId } from "./containerKekMaterial.testFixtures";
import { createContainerKekPredecessorBridge } from "./containerKekPredecessor";
import { createContainerUserRecipientKey } from "./containerUserRecipientKey.testFixtures";

export async function createKeyedContainerFixture(input: {
  readonly containerId: string;
  readonly keyMaterialLabel?: string;
  readonly containerKeyEpochId?: string | null;
  readonly directGrants: readonly ContainerDirectGrant[];
  readonly epoch?: number;
  readonly event?: VerifiedAccessEvent;
  readonly organizationId?: string;
  readonly parent?: VerifiedContainerAccessManifest;
  readonly previousManifestHash?: string | null;
  readonly referencedPrincipalHeads?: ContainerAccessManifestState["referencedPrincipalHeads"];
  readonly signer?: SigningFixture;
  readonly signerUserId?: string;
}): Promise<VerifiedContainerAccessManifest> {
  const containerKeyEpochId =
    input.containerKeyEpochId !== undefined
      ? input.containerKeyEpochId
      : await fixtureContainerKekMaterialId(
          input.keyMaterialLabel ?? `${input.containerId}-key-epoch-1`,
          input.containerId,
        );
  const optionalFields: Partial<
    Parameters<typeof createContainerManifestFixture>[0]
  > = {};
  if (input.epoch !== undefined) {
    Object.assign(optionalFields, { epoch: input.epoch });
  }
  if (input.event !== undefined) {
    Object.assign(optionalFields, { event: input.event });
  }
  if (input.organizationId !== undefined) {
    Object.assign(optionalFields, { organizationId: input.organizationId });
  }
  if (input.parent !== undefined) {
    Object.assign(optionalFields, {
      parentContainerId: input.parent.state.containerId,
      parentManifestHash: input.parent.manifestHash,
    });
  }
  if (input.previousManifestHash !== undefined) {
    Object.assign(optionalFields, {
      previousManifestHash: input.previousManifestHash,
    });
  }
  if (input.referencedPrincipalHeads !== undefined) {
    Object.assign(optionalFields, {
      referencedPrincipalHeads: input.referencedPrincipalHeads,
    });
  }
  if (input.signer !== undefined) {
    Object.assign(optionalFields, { signer: input.signer });
  }
  if (input.signerUserId !== undefined) {
    Object.assign(optionalFields, { signerUserId: input.signerUserId });
  }
  return createContainerManifestFixture({
    containerId: input.containerId,
    containerKeyEpochId,
    directGrants: input.directGrants,
    ...optionalFields,
  });
}

function wrapRecipient(
  containerKeyEpochId: string,
  recipientKind: ContainerKeyWrap["recipientKind"],
  recipientId: string,
  recipientKeyEpochId: string,
  recipientKeyFingerprint: string,
  wrapManifestHash: string,
): Promise<ContainerKeyWrap> {
  return createContainerKeyWrap({
    containerKeyEpochId,
    recipientKind,
    recipientId,
    recipientKeyEpochId,
    recipientKeyFingerprint,
    wrapManifestHash,
  });
}

export function createUserWrapFixture(
  epochId: string,
  recipient: ContainerUserRecipientKey,
  manifestHash: string,
): Promise<ContainerKeyWrap> {
  return wrapRecipient(
    epochId,
    "user",
    recipient.userId,
    recipient.recipientKeyEpochId,
    recipient.recipientKeyFingerprint,
    manifestHash,
  );
}

export function createGroupWrapFixture(
  epochId: string,
  groupHead: ContainerGrantPrincipalHead,
  manifestHash: string,
): Promise<ContainerKeyWrap> {
  return wrapRecipient(
    epochId,
    "group",
    groupHead.principalId,
    derivePrincipalRecipientKeyEpochId(groupHead),
    groupHead.keyFingerprint,
    manifestHash,
  );
}

export function createContainerParentWrapFixture(
  epochId: string,
  parentKekState: VerifiedContainerKekState,
  manifestHash: string,
): Promise<ContainerKeyWrap> {
  return wrapRecipient(
    epochId,
    "container",
    parentKekState.containerId,
    parentKekState.containerKeyEpochId,
    parentKekState.keyEpochHash,
    manifestHash,
  );
}

export async function createVerifiedRootContainerKekFixture(input: {
  readonly containerId: string;
  readonly keyMaterialLabel: string;
  readonly userId: string;
  readonly accessLevel?: ContainerAccessLevel;
}): Promise<{
  readonly manifest: VerifiedContainerAccessManifest;
  readonly userKey: ContainerUserRecipientKey;
  readonly keyEpoch: Awaited<ReturnType<typeof createContainerKeyEpochFixture>>;
  readonly wrap: ContainerKeyWrap;
  readonly kekState: VerifiedContainerKekState;
}> {
  const manifest = await createKeyedContainerFixture({
    containerId: input.containerId,
    keyMaterialLabel: input.keyMaterialLabel,
    directGrants: [userGrant(input.userId, input.accessLevel ?? "admin")],
  });
  const userKey = await createContainerUserRecipientKey(input.userId);
  const keyEpoch = await createContainerKeyEpochFixture({ manifest });
  const wrap = await createUserWrapFixture(
    keyEpoch.id,
    userKey,
    manifest.manifestHash,
  );
  const result = await verifyContainerKekState({
    containerManifest: manifest,
    keyEpoch,
    userRecipientKeys: [userKey],
    wraps: [wrap],
  });
  if (!result.ok) {
    throw result.error;
  }
  return { manifest, userKey, keyEpoch, wrap, kekState: result.value };
}

export async function createLinkedDocumentFixture(input: {
  readonly documentId: string;
  readonly primaryContainer: VerifiedContainerAccessManifest;
  readonly linkedContainerIds?: readonly string[];
  readonly organizationId?: string;
  readonly signer: SigningFixture;
  readonly signerUserId: string;
}): Promise<VerifiedDocumentLinkSetManifest> {
  const organizationId =
    input.organizationId ?? input.primaryContainer.state.organizationId;
  const event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      eventType: "document.link",
      containerId: input.primaryContainer.state.containerId,
      containerManifestHash: input.primaryContainer.manifestHash,
    },
    dependencyManifestHashes: [input.primaryContainer.manifestHash],
    objectId: input.documentId,
    organizationId,
    previousManifestHash: null,
    signer: input.signer,
    signerUserId: input.signerUserId,
  });
  return createDocumentLinkSetManifestFixture({
    documentId: input.documentId,
    event,
    linkedContainerIds: input.linkedContainerIds ?? [
      input.primaryContainer.state.containerId,
    ],
    organizationId,
  });
}

export async function createPredecessorBridgePairFixture() {
  const containerId = crypto.randomUUID();
  const predecessorContainerKey = crypto.getRandomValues(new Uint8Array(32));
  const successorContainerKey = crypto.getRandomValues(new Uint8Array(32));
  const [predecessorContainerKeyEpochId, successorContainerKeyEpochId] =
    await Promise.all([
      computeContainerKekMaterialId({
        containerId,
        keyEpoch: 1,
        keyMaterial: predecessorContainerKey,
      }),
      computeContainerKekMaterialId({
        containerId,
        keyEpoch: 2,
        keyMaterial: successorContainerKey,
      }),
    ]);
  const bridge = await createContainerKekPredecessorBridge({
    containerId,
    predecessorContainerKey,
    predecessorContainerKeyEpochId,
    successorContainerKey,
    successorContainerKeyEpochId,
  });
  return {
    containerId,
    predecessorContainerKey,
    successorContainerKey,
    bridge,
  };
}

/** The latin1 text of every request `@tearleads/core` is sent while `run` runs. */
export async function captureCoreTransportRequests(
  run: () => Promise<unknown>,
): Promise<string[]> {
  const requests: string[] = [];
  const { dispatch } = defaultCoreTransport;
  // The transport reuses its request buffer, so read each request as it is sent.
  spyOn(defaultCoreTransport, "dispatch").mockImplementation((request) => {
    requests.push(Buffer.from(request).toString("latin1"));
    return dispatch.call(defaultCoreTransport, request);
  });
  try {
    await run();
    return requests;
  } finally {
    mock.restore();
  }
}

/** Runs `run` while rewriting each `@tearleads/core` response in place, then restores mocks. */
export async function withRewrittenCoreAnswer<T>(
  rewrite: (answer: string) => string,
  run: () => Promise<T>,
): Promise<T> {
  const { dispatch } = defaultCoreTransport;
  spyOn(defaultCoreTransport, "dispatch").mockImplementation((request) => {
    const response = dispatch.call(defaultCoreTransport, request);
    // One byte per character so length-preserving rewrites keep all other bytes.
    const text = Buffer.from(response).toString("latin1");
    const rewritten = rewrite(text);
    if (rewritten.length !== text.length || rewritten === text) {
      throw new Error("a rewritten answer must differ and keep its length");
    }
    return new Uint8Array(Buffer.from(rewritten, "latin1"));
  });
  try {
    return await run();
  } finally {
    mock.restore();
  }
}

export type NamedVectorValue = readonly [string, unknown];

export function namedVectorCases(
  op: string,
  argument: string,
  values: readonly NamedVectorValue[],
): KeyingVectorCase[] {
  return values.map(([name, value]) => ({
    name: `${op} of ${name}`,
    op,
    args: { [argument]: value },
  }));
}

export async function expectSingleOpVectorFile<TArg>(input: {
  readonly file: string;
  readonly header: readonly string[];
  readonly op: string;
  readonly argument: string;
  readonly samples: readonly NamedVectorValue[];
  readonly probeBase: Record<string, unknown>;
  readonly run: (value: TArg) => unknown;
}): Promise<void> {
  const cases: KeyingVectorCase[] = [
    ...namedVectorCases(input.op, input.argument, input.samples),
    ...fieldProbeCases(input.op, input.argument, input.probeBase),
  ];
  await expectKeyingVectorFile(input.file, input.header, cases, {
    [input.op]: (args: Record<string, unknown>) =>
      input.run(args[input.argument] as TArg),
  });
}

export function valueProbeVectorCases(
  op: string,
  argument: string,
  what: string,
): KeyingVectorCase[] {
  return PROBES.filter(
    ([, probe]) => typeof probe !== "symbol" || probe.description === "value",
  ).map(([name, probe]) => ({
    name: `${op} of ${name} for ${what}`,
    op,
    args: { [argument]: probe },
  }));
}

export function targetDuplicateProbeCases(input: {
  readonly first: Record<string, unknown>;
  readonly sameKeyLabel: string;
  readonly sameKeyVariant: Record<string, unknown>;
  readonly joinedPair: readonly [
    Record<string, unknown>,
    Record<string, unknown>,
  ];
  readonly nonObject: unknown;
}): NamedVectorValue[] {
  return [
    ["a target twice", [input.first, input.first]],
    [input.sameKeyLabel, [input.first, input.sameKeyVariant]],
    ["two targets whose keys join to one text", [...input.joinedPair]],
    ["a bad target after a target twice", [input.first, input.first, {}]],
    ["a target that is no object", [input.nonObject]],
  ];
}
