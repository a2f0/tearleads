import { expect, test } from "bun:test";
import { grantUserAccess } from "../../../test/helpers/containerMutationRoutes";
import {
  buildDocumentLinkRequest,
  commitDocumentLinkSet,
} from "../../../test/helpers/documentLinkMutation";
import {
  buildDocumentPurgeRequest,
  postDocumentPurge,
} from "../../../test/helpers/documentPurge";
import {
  countDocumentRows,
  countTombstones,
} from "../../../test/helpers/documentPurgeFootprint";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

test("POST document purge rejects a document linked to more than one container", async () => {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const created = await createDocument({ owner, root });
  await commitDocumentLinkSet({
    documentId: created.id,
    operation: "link",
    owner,
    request: await buildDocumentLinkRequest({
      child,
      createdDocument: created,
      owner,
      root,
    }),
  });

  const before = await countDocumentRows(created.id);
  expect(before.documents).toBe(1);
  expect(before.currentDocumentLinks).toBe(2);

  const response = await postDocumentPurge({
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root,
  });

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error:
      "Document must be linked to a single container before it can be purged",
  });

  // Nothing was deleted: the full per-document footprint is unchanged.
  const after = await countDocumentRows(created.id);
  expect(after).toEqual(before);
  expect(
    await countTombstones({
      containerId: root.kekState.containerId,
      documentId: created.id,
    }),
  ).toBe(0);
});

test("POST document purge rejects callers without container admin access (outsiders and write collaborators)", async () => {
  const owner = await registeredUser();
  const outsider = await registeredUser();
  const writer = await registeredUser();
  const root = await bootstrapRoot(owner);
  const sharedRoot = await grantUserAccess({
    accessLevel: "write",
    container: root,
    recipient: writer,
    signer: owner,
  });
  const created = await createDocument({ owner, root: sharedRoot });

  const outsiderResponse = await postDocumentPurge({
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root: sharedRoot,
    token: outsider.token,
  });
  expect([403, 404]).toContain(outsiderResponse.status);

  const writerResponse = await postDocumentPurge({
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner: writer,
    root: sharedRoot,
  });
  expect(writerResponse.status).toBe(403);

  const after = await countDocumentRows(created.id);
  expect(after.documents).toBe(1);
  expect(after.currentDocumentLinks).toBe(1);
  expect(after.accessManifests).toBeGreaterThan(0);
  expect(after.documentContentKeyEpochs).toBeGreaterThan(0);
  expect(
    await countTombstones({
      containerId: sharedRoot.kekState.containerId,
      documentId: created.id,
    }),
  ).toBe(0);
});

test("POST document purge returns 404 for an unknown document id", async () => {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);

  const response = await postDocumentPurge({
    documentId: crypto.randomUUID(),
    documentManifestHash: "0".repeat(64),
    owner,
    root,
  });

  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "Document not found" });
});

// An access event is stored as it was signed, and Postgres takes no U+0000
// in `text`: left to the store, such an event would be a server error. The
// event parser bounds the two strings a signer chooses freely, so the
// request is refused for its shape. The signer holds an event to the same
// bounds, so each is sent here under the signature it had.
test("POST document purge refuses an event whose names no store holds", async () => {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const created = await createDocument({ owner, root });
  const request = await buildDocumentPurgeRequest({
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root,
  });
  const before = await countDocumentRows(created.id);

  for (const [key, name, reason] of [
    ["signerDeviceId", "dev\u0000ice", "may not hold a control character"],
    ["eventId", "ev\u0000ent", "may not hold a control character"],
    ["signerDeviceId", "dev\ud800ice", "must be well-formed Unicode"],
    ["signerDeviceId", "d".repeat(129), "may be at most 128 characters"],
    ["eventId", "e".repeat(129), "may be at most 128 characters"],
  ] as const) {
    const response = await routeApp.request(`/documents/${created.id}/purge`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        event: { ...request.event, [key]: name },
      }),
    });
    expect([response.status, await response.json()]).toEqual([
      400,
      { error: `access event.${key} ${reason}` },
    ]);
  }
  expect(await countDocumentRows(created.id)).toEqual(before);
});
