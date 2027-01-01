import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  documentPeerOwners,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import {
  deviceSignerName,
  generateUserDeviceKeys,
  toFingerprint,
} from "@tearleads/crypto";
import {
  emptyVersionVector,
  encodeVersionVectorCounters,
} from "@tearleads/loro";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import { isContainerMutationResponse } from "@tearleads/validators/response";
import { and, eq, inArray } from "drizzle-orm";
import { routeApp } from "../../../src/routeApp";
import { commitDeviceChange } from "../auth/userDeviceChain";
import { authenticate } from "../authenticate";
import { postDocumentSync } from "../blobs/staleBundleHealKit";
import { withStoredContainerMutation } from "../containers/storedContainerMutation";
import {
  createSignedDocumentSyncRequest,
  type DeclaredSpan,
  type DocumentUpdateSignerOverride,
} from "../documentUpdateRequests";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  buildRootGrantRequest,
  createDocument,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { registerUser } from "../registerUser";
import type { CreatedDocumentFixture } from "./documentAcknowledgementFixture";

export interface SharedWriterDocument {
  readonly created: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  readonly writer: TestUser;
}

/** A document in the owner's root, which the owner shares with a writer. */
export async function sharedWriterDocument(): Promise<SharedWriterDocument> {
  const owner = createTestUser();
  const writer = createTestUser();
  for (const user of [owner, writer]) {
    await registerUser(user);
    await authenticate(user);
  }
  const root = await bootstrapRoot(owner);
  const shared = await routeApp.request(
    `/containers/${root.kekState.containerId}/share`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await buildRootGrantRequest({
          accessLevel: "write",
          previous: root.bundle,
          previousKekState: root.kekState,
          recipient: writer,
          signer: owner,
        }),
      ),
    },
  );
  expect(shared.status).toBe(200);
  const sharedBody = await shared.json();
  if (!isContainerMutationResponse(sharedBody)) {
    throw new Error("Expected a shared root");
  }
  const stored = await withStoredContainerMutation(sharedBody);
  const sharedRoot: StoredRootFixture = {
    bundle: await accessManifestFromContainerResponse(stored),
    kekState: await kekStateFromContainerResponse(stored),
    principalPolicies: root.principalPolicies,
  };
  const created = await createDocument({ owner, root: sharedRoot });
  return { created, owner, root: sharedRoot, writer };
}

/** A declared span of one peer, `[start, end)`. */
export function peerSpan(
  peerId: string,
  start: number,
  end: number,
): DeclaredSpan {
  return {
    partialEndVersionVector: encodeVersionVectorCounters({ [peerId]: end }),
    partialStartVersionVector:
      start === 0
        ? emptyVersionVector()
        : encodeVersionVectorCounters({ [peerId]: start }),
  };
}

/** One update of a request: its span, and the dependencies it declares. */
export interface PeerUpdate extends DeclaredSpan {
  readonly dependencyVersionVector?: string;
}

/** `span`, declaring that it depends on each peer up to its end (exclusive). */
export function dependingOn(
  span: DeclaredSpan,
  ends: Readonly<Record<string, number>>,
): PeerUpdate {
  return {
    ...span,
    dependencyVersionVector: encodeVersionVectorCounters(ends),
  };
}

/** One sync request carrying a signed update per span, in order. */
async function peerSyncRequest(
  fixture: SharedWriterDocument,
  user: TestUser,
  spans: readonly PeerUpdate[],
  signer?: DocumentUpdateSignerOverride,
): Promise<{
  readonly request: DocumentSyncRequest;
  readonly updateIds: readonly string[];
}> {
  const signed = [];
  for (const { dependencyVersionVector, ...declaredSpan } of spans) {
    signed.push(
      await createSignedDocumentSyncRequest({
        created: fixture.created,
        declaredSpan,
        dependencyVersionVector,
        owner: user,
        root: fixture.root,
        signer,
      }),
    );
  }
  const [first] = signed;
  if (!first) throw new Error("Expected at least one span");
  return {
    request: {
      ...first.request,
      outgoingUpdates: signed.flatMap((entry) => entry.request.outgoingUpdates),
    },
    updateIds: signed.map((entry) => entry.updateId),
  };
}

/** Posts one update per span as `user` and returns the response. */
export async function syncPeerSpans(
  fixture: SharedWriterDocument,
  user: TestUser,
  spans: readonly PeerUpdate[],
  signer?: DocumentUpdateSignerOverride,
  options?: { readonly recoveryRepublish?: boolean },
) {
  const { request, updateIds } = await peerSyncRequest(
    fixture,
    user,
    spans,
    signer,
  );
  const response = await postDocumentSync(user, fixture.created.id, {
    ...request,
    ...(options?.recoveryRepublish === undefined
      ? {}
      : { recoveryRepublish: options.recoveryRepublish }),
  });
  return { response, updateIds };
}

export async function peerOwnerRecord(
  documentId: string,
  peerId: string,
): Promise<{
  readonly ownerDeviceId: string;
  readonly ownerKeyFingerprint: string;
  readonly ownerUserId: string;
} | null> {
  const [row] = await db
    .select({
      ownerDeviceId: documentPeerOwners.ownerDeviceId,
      ownerKeyFingerprint: documentPeerOwners.ownerKeyFingerprint,
      ownerUserId: documentPeerOwners.ownerUserId,
    })
    .from(documentPeerOwners)
    .where(
      and(
        eq(documentPeerOwners.documentId, documentId),
        eq(documentPeerOwners.peerId, peerId),
      ),
    );
  return row ?? null;
}

export async function peerOwner(
  documentId: string,
  peerId: string,
): Promise<string | null> {
  return (await peerOwnerRecord(documentId, peerId))?.ownerUserId ?? null;
}

export async function committedUpdateIds(
  updateIds: readonly string[],
): Promise<string[]> {
  const rows = await db
    .select({ id: documentUpdates.id })
    .from(documentUpdates)
    .where(inArray(documentUpdates.id, [...updateIds]));
  return rows.map((row) => row.id);
}

function buildDeviceSigner(
  device: TestUser["device"],
  stateHash: string,
  keyFingerprint: string,
): DocumentUpdateSignerOverride {
  return {
    deviceName: deviceSignerName({ deviceId: device.deviceId, stateHash }),
    keyFingerprint,
    signingPrivateKey: device.signingKeyPair.signingPrivateKey,
  };
}

export async function enrollSiblingDeviceSigners(
  user: TestUser,
  signedAt = "2026-04-28T12:00:00.000Z",
) {
  const deviceA = user.device;
  const stateHash1 = user.userDeviceStateHash;
  if (!stateHash1) throw new Error("Expected genesis userDeviceStateHash");
  const deviceAFingerprint = await toFingerprint(
    deviceA.signingKeyPair.signingPublicKey,
  );
  const deviceASignerBefore = buildDeviceSigner(
    deviceA,
    stateHash1,
    deviceAFingerprint,
  );
  const enrollSibling = async () => {
    const deviceB = generateUserDeviceKeys();
    const { stateHash: stateHash2 } = await commitDeviceChange(user, {
      add: deviceB,
      signedAt,
    });
    const deviceBFingerprint = await toFingerprint(
      deviceB.signingKeyPair.signingPublicKey,
    );
    return {
      deviceASigner: buildDeviceSigner(deviceA, stateHash2, deviceAFingerprint),
      deviceB,
      deviceBFingerprint,
      deviceBSigner: buildDeviceSigner(deviceB, stateHash2, deviceBFingerprint),
      stateHash2,
    };
  };
  return {
    deviceA,
    deviceAFingerprint,
    deviceASignerBefore,
    enrollSibling,
    stateHash1,
  };
}
