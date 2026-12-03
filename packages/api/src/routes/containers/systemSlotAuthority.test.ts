import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { isContainerMutationResponse } from "@tearleads/validators/response";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  buildCreateRequest,
  buildMetadataDocumentCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containerCreateRequests";
import { buildChildCreateRequest } from "../../../test/helpers/containerMutationArtifactKit";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  buildRootGrantRequest,
  createDocumentRequest,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import { decodeServedContainerProjection } from "../../../test/helpers/servedWriterProjection";
import { routeApp } from "../../routeApp";

test("composite creation rejects a slot different from its signed state", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const container = await buildChildCreateRequest({
    root,
    signer: owner,
    systemSlot: `sys_v1_${"a".repeat(43)}`,
  });
  const response = await routeApp.request(
    "/containers/with-metadata-document",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
      },
      body: JSON.stringify({
        systemSlot: `sys_v1_${"b".repeat(43)}`,
        container,
        metadataDocument: await createDocumentRequest({ owner, root }),
      }),
    },
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "System slot does not match the signed container state",
  });
});

test("a root writer can create folders but cannot mint a system destination", async () => {
  const owner = createTestUser();
  const writer = createTestUser();
  for (const user of [owner, writer]) {
    await registerUser(user);
    await authenticate(user);
  }
  const root = await bootstrapRoot(owner);
  const share = await routeApp.request(
    `/containers/${owner.rootContainerId}/share`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
      },
      body: JSON.stringify(
        await buildRootGrantRequest({
          previous: root.bundle,
          previousKekState: root.kekState,
          recipient: writer,
          signer: owner,
          accessLevel: "write",
        }),
      ),
    },
  );
  expect(share.status).toBe(200);
  const shared = await share.json();
  invariant(isContainerMutationResponse(shared), "expected shared root");
  const sharedRoot = {
    ...root,
    bundle: await accessManifestFromContainerResponse(shared),
    kekState: await kekStateFromContainerResponse(shared),
  };
  for (const systemSlot of [null, `sys_v1_${"a".repeat(43)}`]) {
    const response = await routeApp.request(
      "/containers/with-metadata-document",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${writer.token}`,
        },
        body: JSON.stringify(
          await withMetadataDocumentForCreate({
            container: await buildChildCreateRequest({
              root: sharedRoot,
              signer: writer,
              systemSlot,
            }),
            parent: sharedRoot.bundle,
            signer: writer,
          }),
        ),
      },
    );
    expect(response.status).toBe(systemSlot === null ? 200 : 403);
  }
});

test("a read-only root recipient can verify destination roles", async () => {
  const owner = createTestUser();
  const reader = createTestUser();
  for (const user of [owner, reader]) {
    await registerUser(user);
    await authenticate(user);
  }
  const root = await bootstrapRoot(owner);
  const granted = await routeApp.request(
    `/containers/${owner.rootContainerId}/share`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
      },
      body: JSON.stringify(
        await buildRootGrantRequest({
          previous: root.bundle,
          previousKekState: root.kekState,
          recipient: reader,
          signer: owner,
          accessLevel: "read",
        }),
      ),
    },
  );
  expect(granted.status).toBe(200);
  const projection = await routeApp.request(
    `/containers/${owner.rootContainerId}/writer-projection`,
    { headers: { Authorization: `Bearer ${reader.token}` } },
  );
  expect(projection.status).toBe(200);
  const body = decodeServedContainerProjection(await projection.json());
  expect(body.path.at(-1)?.state).toMatchObject({ parentContainerId: null });
  const shared = await granted.json();
  invariant(isContainerMutationResponse(shared), "expected shared root");
  const readerRootBundle = await accessManifestFromContainerResponse(shared);
  const mutation = await routeApp.request(
    "/containers/with-metadata-document",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${reader.token}`,
      },
      body: JSON.stringify(
        await withMetadataDocumentForCreate({
          container: await buildChildCreateRequest({
            root: {
              ...root,
              bundle: readerRootBundle,
              kekState: await kekStateFromContainerResponse(shared),
            },
            signer: reader,
            systemSlot: null,
          }),
          parent: readerRootBundle,
          signer: reader,
        }),
      ),
    },
  );
  expect(mutation.status).toBe(403);
});

test("duplicate signed system slots return a conflict", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const requests = await Promise.all(
    [0, 1].map(async () =>
      withMetadataDocumentForCreate({
        container: await buildChildCreateRequest({
          root,
          signer: owner,
          systemSlot: `sys_v1_${"d".repeat(43)}`,
        }),
        parent: root.bundle,
        signer: owner,
      }),
    ),
  );
  const responses = await Promise.all(
    requests.map((request) =>
      routeApp.request("/containers/with-metadata-document", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.token}`,
        },
        body: JSON.stringify(request),
      }),
    ),
  );
  expect(responses.map((response) => response.status).sort()).toEqual([
    200, 409,
  ]);
});

test("a create for a taken system slot returns a final conflict without SQL", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const systemSlot = `sys_v1_${"e".repeat(43)}`;
  const statuses: number[] = [];
  let refusal: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const request = await withMetadataDocumentForCreate({
      container: await buildChildCreateRequest({
        root,
        signer: owner,
        systemSlot,
      }),
      parent: root.bundle,
      signer: owner,
    });
    const response = await routeApp.request(
      "/containers/with-metadata-document",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.token}`,
        },
        body: JSON.stringify(request),
      },
    );
    statuses.push(response.status);
    if (response.status === 409) refusal = await response.json();
  }
  expect(statuses).toEqual([200, 409]);
  expect(refusal).toEqual({
    error: "Container system slot is already taken",
    systemSlotTaken: true,
  });
});

test("a compound create for a taken system slot returns the same final conflict", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const systemSlot = `sys_v1_${"f".repeat(43)}`;
  const statuses: number[] = [];
  let refusal: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const containerId = crypto.randomUUID();
    const container = await buildCreateRequest({
      containerId,
      parent: root.bundle,
      parentKekState: root.kekState,
      signer: owner,
      systemSlot,
    });
    const response = await routeApp.request(
      "/containers/with-metadata-document",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.token}`,
        },
        body: JSON.stringify({
          systemSlot,
          container,
          metadataDocument: await buildMetadataDocumentCreateRequest({
            containerId,
            containerRequest: container,
            parent: root.bundle,
            signer: owner,
          }),
        }),
      },
    );
    statuses.push(response.status);
    if (response.status === 409) refusal = await response.json();
  }
  expect(statuses).toEqual([200, 409]);
  expect(refusal).toEqual({
    error: "Container system slot is already taken",
    systemSlotTaken: true,
  });
});
