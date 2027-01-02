import { expect } from "bun:test";
import { purgeOrganizationForTest } from "@tearleads/api/test-runtime";
import { PurgedOrganizationRecoveryBillingRequiredError } from "@tearleads/client-sdk";
import type { Device } from "../../harness/device";
import { readDocument, readText } from "../../harness/documentReads";
import { startTrial } from "../../harness/startTrial";
import { until } from "../../harness/until";
import type { Folder, SharedDocument, User, World } from "../../harness/world";

/** Runs the full billing-purge replacement flow, starting a trial when required. */
async function recoverPersonalOrganization(
  device: Device,
  purgedOrganizationId: string,
  options?: { readonly expectBillingRequired?: boolean },
) {
  const firstAttempt = await device.sdk.session
    .recoverPurgedOrganization(purgedOrganizationId)
    .then(
      (result) => ({ kind: "recovered" as const, result }),
      (error: unknown) => ({ kind: "error" as const, error }),
    );
  if (firstAttempt.kind === "recovered") {
    if (options?.expectBillingRequired !== false) {
      throw new Error(
        "Expected billing-required error before starting a trial",
      );
    }
    if (!firstAttempt.result) {
      throw device.failure("purged organization recovery returned null");
    }
    expect(firstAttempt.result.replacedOrganizationId).toBe(
      purgedOrganizationId,
    );
    return firstAttempt.result;
  }
  if (
    !(
      firstAttempt.error instanceof
      PurgedOrganizationRecoveryBillingRequiredError
    )
  ) {
    throw firstAttempt.error;
  }
  const billingError = firstAttempt.error;
  const trial = await startTrial(
    device,
    billingError.replacementOrganizationId,
  );
  expect(trial?.status).toBe("trialing");

  const recovered =
    await device.sdk.session.recoverPurgedOrganization(purgedOrganizationId);
  if (!recovered) throw device.failure("purged organization recovery failed");
  expect(recovered.organizationId).toBe(billingError.replacementOrganizationId);
  expect(recovered.replacedOrganizationId).toBe(purgedOrganizationId);
  return recovered;
}

interface WsFrame {
  readonly declarationId?: unknown;
  readonly type?: unknown;
  readonly [key: string]: unknown;
}

function isWsFrame(value: unknown): value is WsFrame {
  return typeof value === "object" && value !== null;
}

/** Connects a real server-events WebSocket and forwards document hints to `store`. */
export async function connectDocumentRealtime(input: {
  readonly device: Device;
  readonly folderId: string;
  readonly store: {
    updateRuntime: (
      runtime: ReturnType<Device["sdk"]["documents"]["workflowRuntime"]>,
    ) => void;
  };
}) {
  const ticket = await input.device.sdk.requestWebSocketTicket();
  if (!ticket) throw input.device.failure("could not mint a WebSocket ticket");
  const ws = input.device.sdk.openServerEventsSocket(
    `${input.device.apiOrigin.replace(/^http/u, "ws")}/events`,
    ticket,
  );
  const frames: WsFrame[] = [];
  let nextEventId = 1;
  ws.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    const parsed: unknown = JSON.parse(event.data);
    if (!isWsFrame(parsed)) return;
    const frame = parsed;
    frames.push(frame);
    if (
      frame.type === "document_update_created" ||
      frame.type === "document_mutation_created"
    ) {
      input.device.sdk.events.push({ ...frame, id: String(nextEventId++) });
      input.store.updateRuntime(
        input.device.sdk.documents.workflowRuntime(input.folderId),
      );
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WS failed to open")), {
      once: true,
    });
  });
  const declarationId = crypto.randomUUID();
  ws.send(
    JSON.stringify({
      containerIds: [input.folderId],
      declarationId,
      type: "known_containers",
    }),
  );
  await until(
    () =>
      frames.some(
        (frame) =>
          frame.type === "known_containers_ack" &&
          frame.declarationId === declarationId,
      ),
    `${input.device.label} known_containers_ack`,
  );
  input.device.sdk.events.setConnected(true);
  input.store.updateRuntime(
    input.device.sdk.documents.workflowRuntime(input.folderId),
  );
  return { close: () => ws.close(), frames };
}

/** Recovers `staleOwner` after a purge and waits for `document` to republish under fresh derived ids. */
export async function recoverAndRepublishDocument(input: {
  readonly document: SharedDocument;
  readonly expectedSeedText: string;
  readonly folder: Folder;
  readonly oldOrgId: string;
  readonly owner: User;
  readonly staleDocLocalId: string;
  readonly staleOwner: Device;
  readonly world: World;
}) {
  input.staleOwner.setOnline(true);
  const recovered = await recoverPersonalOrganization(
    input.staleOwner,
    input.oldOrgId,
  );
  const ownerDevice = await input.world.reloadDevice(
    input.owner,
    input.staleOwner,
  );
  const recoveredTree = await ownerDevice.tree();
  await recoveredTree.refresh();
  recoveredTree.requestSync();
  await ownerDevice.idle();

  const recoveredNode = recoveredTree
    .getSnapshot()
    .nodes.find((node) => node.name === input.folder.name);
  if (!recoveredNode) {
    throw ownerDevice.failure(
      `recovered folder ${input.folder.name} missing from replacement tree`,
    );
  }
  expect(recoveredNode.id).not.toBe(input.folder.id);
  const recoveredFolder: Folder = {
    id: recoveredNode.id,
    name: input.folder.name,
  };

  const recoveredDocStore = ownerDevice.sdk.documents.open({
    containerId: recoveredFolder.id,
    localId: input.staleDocLocalId,
  });
  await recoveredDocStore.ensureInitialized();
  await recoveredDocStore.requestRemoteSyncAndWait(
    new AbortController().signal,
  );
  await ownerDevice.idle();
  await until(
    async () =>
      recoveredDocStore.getSnapshot().documentId !== null &&
      !(
        await ownerDevice.sdk.containerContents
          .documentQueries()
          .listPendingWrites()
      ).some((item) => item.localId === input.staleDocLocalId),
    "recovered folder and document to republish",
  );
  const recoveredDocumentId = recoveredDocStore.getSnapshot().documentId;
  if (!recoveredDocumentId) {
    throw ownerDevice.failure("recovered document has no remote id");
  }
  expect(recoveredDocumentId).not.toBe(input.document.documentId);
  expect(recoveredDocStore.getSnapshot().text).toBe(input.expectedSeedText);

  const recoveredDocument: SharedDocument = {
    containerId: recoveredFolder.id,
    documentId: recoveredDocumentId,
  };
  input.world.model.addContainer({
    containerId: recovered.containerId,
    owner: input.owner.userId,
    parentId: null,
  });
  if (
    recoveredNode.parentId &&
    recoveredNode.parentId !== recovered.containerId
  ) {
    input.world.model.addContainer({
      containerId: recoveredNode.parentId,
      owner: input.owner.userId,
      parentId: recovered.containerId,
    });
  }
  input.world.model.addContainer({
    containerId: recoveredFolder.id,
    owner: input.owner.userId,
    parentId: recoveredNode.parentId ?? recovered.containerId,
  });
  input.world.model.addDocument(
    recoveredDocument.documentId,
    recoveredFolder.id,
    input.expectedSeedText,
  );

  return {
    ownerDevice,
    recovered,
    recoveredDocStore,
    recoveredDocument,
    recoveredFolder,
  };
}

/** Recovers a fresh owner device onto the winning replacement org and waits for its document history to settle. */
export async function adoptAndSyncFreshOwnerDevice(input: {
  readonly device: Device;
  readonly localDocId: string;
  readonly oldOrgId: string;
  readonly owner: User;
  readonly recoveredDocumentId: string;
  readonly recoveredFolderId: string;
  readonly recoveredOrgId: string;
  readonly world: World;
}) {
  const recovered = await recoverPersonalOrganization(
    input.device,
    input.oldOrgId,
    { expectBillingRequired: false },
  );
  expect(recovered.organizationId).toBe(input.recoveredOrgId);
  const reloaded = await input.world.reloadDevice(input.owner, input.device);
  const tree = await reloaded.tree();
  await tree.refresh();
  tree.requestSync();
  await reloaded.idle();

  const activeLocalId =
    (await reloaded.sdk.documents.findLocalIdByDocumentId(
      input.recoveredDocumentId,
    )) ?? input.localDocId;
  const beforeWrites = reloaded.transport.history.length;
  const store = reloaded.sdk.documents.open({
    containerId: input.recoveredFolderId,
    localId: activeLocalId,
  });
  await store.ensureInitialized();
  await store.requestRemoteSyncAndWait(new AbortController().signal);
  await reloaded.idle();
  await until(
    async () =>
      store.getSnapshot().documentId === input.recoveredDocumentId &&
      !(
        await reloaded.sdk.containerContents
          .documentQueries()
          .listPendingWrites()
      ).some((item) => item.localId === activeLocalId),
    "fresh owner device to adopt replacement document and merge its history",
  );
  return { beforeWrites, device: reloaded, store };
}

/**
 * Registers persistent `alice` plus `memberNames`, creates `"Shared"` with an
 * initial `"seed\n"` document, shares it with every member, spawns optional
 * extra persistent Alice devices, and verifies all devices read `"seed\n"`.
 */
export async function setupPersistentSharedDocument(
  world: World,
  options?: {
    readonly extraOwnerDevices?: number | undefined;
    readonly memberNames?: readonly string[] | undefined;
  },
): Promise<{
  readonly alice: User;
  readonly document: SharedDocument;
  readonly extraOwnerDevices: readonly Device[];
  readonly folder: Folder;
  readonly memberDevices: readonly Device[];
  readonly members: readonly User[];
  readonly oldRef: ReturnType<World["documentRef"]>;
  readonly staleAlice: Device;
}> {
  const alice = await world.register("alice", { persistent: true });
  const members: User[] = [];
  for (const name of options?.memberNames ?? ["bob"]) {
    const member = await world.register(name);
    await world.addToOrganization(alice, member);
    members.push(member);
  }

  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "seed\n");
  for (const member of members) {
    await world.shareWithUser(alice, folder, member);
  }

  const staleAlice = alice.devices[0];
  if (!staleAlice) throw new Error("Expected Alice's original device");
  const memberDevices = members.map((member) => {
    const device = member.devices[0];
    if (!device) throw new Error(`Expected ${member.name}'s original device`);
    return device;
  });
  const extraOwnerDevices: Device[] = [];
  for (let i = 0; i < (options?.extraOwnerDevices ?? 0); i += 1) {
    extraOwnerDevices.push(await world.newDevice(alice, { persistent: true }));
  }

  const oldRef = world.documentRef(document);
  for (const device of [staleAlice, ...extraOwnerDevices, ...memberDevices]) {
    expect(await readText(device, oldRef)).toBe("seed\n");
  }

  return {
    alice,
    document,
    extraOwnerDevices,
    folder,
    memberDevices,
    members,
    oldRef,
    staleAlice,
  };
}

export async function requireLocalDocumentId(
  device: Device,
  documentId: string,
): Promise<string> {
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) {
    throw new Error(`Expected local doc id on ${device.label}`);
  }
  return localId;
}

export async function purgeAndAssertSingleOrg(orgId: string): Promise<void> {
  expect(await purgeOrganizationForTest(orgId)).toEqual({
    claimed: 1,
    failed: 0,
    purged: 1,
  });
}

export async function waitForDocumentPendingWritesToSettle(
  device: Device,
  documentId: string,
  label: string,
): Promise<void> {
  await until(
    async () =>
      !(
        await device.sdk.containerContents.documentQueries().listPendingWrites()
      ).some((item) => item.remoteId === documentId),
    label,
  );
}

export async function expectFreshDeviceInReplacementReads(
  world: World,
  owner: User,
  recoveredOrgId: string,
  recoveredDocument: SharedDocument,
  expectedText: string,
): Promise<void> {
  const freshInReplacement = await world.newDevice(owner);
  freshInReplacement.enterOrganization(recoveredOrgId);
  expect(
    await readText(freshInReplacement, world.documentRef(recoveredDocument)),
  ).toBe(expectedText);
}

/** Re-invites `member` to the replacement org, re-shares `recoveredFolder`, and opens `recoveredDocument`. */
export async function reinviteAndOpenRecoveredDocument(
  world: World,
  input: {
    readonly expectedText: string;
    readonly member: User;
    readonly memberDevice: Device;
    readonly owner: User;
    readonly ownerDevice: Device;
    readonly recoveredDocument: SharedDocument;
    readonly recoveredFolder: Folder;
  },
) {
  await world.addToOrganization(input.owner, input.member, input.ownerDevice);
  await world.shareWithUser(
    input.owner,
    input.recoveredFolder,
    input.member,
    input.ownerDevice,
  );
  await input.memberDevice.holdFolder(input.recoveredFolder.id);

  const recoveredRef = world.documentRef(input.recoveredDocument);
  const beforeWrites = input.memberDevice.transport.history.length;
  const store = await readDocument(input.memberDevice, recoveredRef);
  if (!store) {
    throw input.memberDevice.failure("cannot open re-shared document");
  }
  expect(store.getSnapshot().text).toBe(input.expectedText);
  return { beforeWrites, recoveredRef, store };
}
