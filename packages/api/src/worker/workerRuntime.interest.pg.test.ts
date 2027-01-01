import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isContainerMutationResponse } from "@tearleads/validators/response";
import {
  accessManifestFromContainerResponse,
  buildRootGrantRequest,
  kekStateFromContainerResponse,
  registeredRoot,
} from "../../test/helpers/keyingWriterProjectionKit";
import { buildRootRevokeRequest } from "../../test/helpers/keyingWriterProjectionRevoke";
import {
  attachWorkerLogs,
  databaseKind,
  expectJson,
  field,
  type LocalWorker,
  loginThroughWorker,
  openRealtimeSocket,
  postJson,
  START_TIMEOUT_MS,
  startLocalWorker,
  stringField,
  waitForFrame,
} from "../../test/helpers/localWorker";
import { getDefaultOrganizationId } from "../../test/helpers/organizations/organizationMembership";
import { registeredUser } from "../../test/helpers/registerUser";

type RealtimeSocket = Awaited<ReturnType<typeof openRealtimeSocket>>;

async function expectContainerInterestAck(input: {
  readonly containerIds: readonly string[];
  readonly declarationId: string;
  readonly expectedContainerIds: readonly string[];
  readonly label: string;
  readonly socket: RealtimeSocket;
}) {
  input.socket.socket.send(
    JSON.stringify({
      type: "known_containers",
      declarationId: input.declarationId,
      containerIds: input.containerIds,
    }),
  );
  expect(
    await waitForFrame(
      input.socket.frames,
      (frame) => field(frame, "declarationId") === input.declarationId,
      input.label,
    ),
  ).toEqual({
    type: "known_containers_ack",
    declarationId: input.declarationId,
    containerIds: [...input.expectedContainerIds],
  });
}

/**
 * Container interest through the realtime hub in workerd: a declaration is
 * authorized against the database, a mutation from another session reaches
 * the declared socket, and revoking a grant drops the revoked user's
 * interest. The users and signed mutations come from the in-process fixtures
 * over the shared lane database; the Worker handles every request and socket.
 */
describe.skipIf(databaseKind !== "postgres")("Worker runtime interest", () => {
  let worker: LocalWorker;

  beforeAll(async () => {
    worker = await startLocalWorker();
    attachWorkerLogs(worker.logs);
  }, START_TIMEOUT_MS + 10_000);

  afterAll(async () => {
    await worker?.stop();
  });

  test("authorizes, delivers, and revokes container interest", async () => {
    const base = worker.origin;
    // In-process sessions let the signed-mutation fixtures read what they
    // need; the Worker issues its own sessions below.
    const { owner, root } = await registeredRoot();
    const recipient = await registeredUser();
    const rootId = root.kekState.containerId;

    // The owner watches from one session and writes from another, so the
    // hub's author exclusion does not hide the write from the watcher.
    const ownerSocket = await openRealtimeSocket(
      base,
      await loginThroughWorker(base, owner),
    );
    const ownerToken = await loginThroughWorker(base, owner);
    const recipientSocket = await openRealtimeSocket(
      base,
      await loginThroughWorker(base, recipient),
    );

    // Authorization: the owner's root is accepted, a foreign id is not.
    await expectContainerInterestAck({
      containerIds: [rootId, crypto.randomUUID()],
      declarationId: "owner-1",
      expectedContainerIds: [rootId],
      label: "owner acknowledgement",
      socket: ownerSocket,
    });
    await expectContainerInterestAck({
      containerIds: [rootId],
      declarationId: "recipient-1",
      expectedContainerIds: [],
      label: "recipient acknowledgement before the grant",
      socket: recipientSocket,
    });

    // Delivery: the owner's other session grants the recipient; the watching
    // socket hears about the root mutation.
    const shared = await expectJson(
      await postJson(
        `${base}/containers/${rootId}/share`,
        await buildRootGrantRequest({
          previous: root.bundle,
          previousKekState: root.kekState,
          recipient,
          signer: owner,
        }),
        { authorization: `Bearer ${ownerToken}` },
      ),
      200,
    );
    if (!isContainerMutationResponse(shared)) {
      throw new Error(`Unexpected share response ${JSON.stringify(shared)}`);
    }
    const hint = await waitForFrame(
      ownerSocket.frames,
      (frame) =>
        field(frame, "type") === "container_mutation_created" &&
        field(frame, "containerId") === rootId,
      "container mutation hint",
    );
    expect(field(hint, "eventType")).toBe("container.grant");

    // Now the recipient's declaration is authorized.
    await expectContainerInterestAck({
      containerIds: [rootId],
      declarationId: "recipient-2",
      expectedContainerIds: [rootId],
      label: "recipient acknowledgement after the grant",
      socket: recipientSocket,
    });

    // Revocation: the owner revokes the grant; the hub drops the recipient's
    // interest and tells the client to resync.
    await expectJson(
      await postJson(
        `${base}/containers/${rootId}/revoke`,
        await buildRootRevokeRequest({
          previous: await accessManifestFromContainerResponse(shared),
          previousKekState: await kekStateFromContainerResponse(shared),
          revokedUser: recipient,
          signer: owner,
        }),
        { authorization: `Bearer ${ownerToken}` },
      ),
      200,
    );
    expect(
      await waitForFrame(
        recipientSocket.frames,
        (frame) => field(frame, "type") === "resync_required",
        "resync after revocation",
      ),
    ).toEqual({ type: "resync_required", containerIds: [rootId] });
    await expectContainerInterestAck({
      containerIds: [rootId],
      declarationId: "recipient-3",
      expectedContainerIds: [],
      label: "recipient acknowledgement after revocation",
      socket: recipientSocket,
    });

    ownerSocket.close(1000, "done");
    recipientSocket.close(1000, "done");
  }, 120_000);

  test("answers a declared memberships revision with the list route's own", async () => {
    const base = worker.origin;
    const user = await registeredUser();
    const organizationId = await getDefaultOrganizationId(user.userId);
    const watcherToken = await loginThroughWorker(base, user);
    const otherDevice = {
      authorization: `Bearer ${await loginThroughWorker(base, user)}`,
    };
    const listedRevision = async (): Promise<string> =>
      stringField(
        await expectJson(
          await fetch(`${base}/organization-memberships`, {
            headers: otherDevice,
          }),
          200,
        ),
        "revision",
      );
    const socket = await openRealtimeSocket(base, watcherToken);
    const acknowledged = async (
      declarationId: string,
      organizationMembershipsRevision?: string,
    ) => {
      socket.socket.send(
        JSON.stringify({
          type: "known_containers",
          declarationId,
          containerIds: [],
          ...(organizationMembershipsRevision === undefined
            ? {}
            : { organizationMembershipsRevision }),
        }),
      );
      return waitForFrame(
        socket.frames,
        (frame) => field(frame, "declarationId") === declarationId,
        `acknowledgement ${declarationId}`,
      );
    };

    // A client holding no list asks for nothing and is told nothing.
    expect(await acknowledged("none")).toEqual({
      type: "known_containers_ack",
      declarationId: "none",
      containerIds: [],
    });
    // A client naming a revision learns the current one, whatever it named.
    const initial = await listedRevision();
    for (const named of [initial, "revision-from-another-list"]) {
      expect(await acknowledged(`held-${named}`, named)).toEqual({
        type: "known_containers_ack",
        declarationId: `held-${named}`,
        containerIds: [],
        organizationMembershipsRevision: initial,
      });
    }

    // A choice made on another device reaches the open socket as a hint, and
    // the next declaration is answered with the list's new revision.
    const paused = await fetch(
      `${base}/organization-memberships/${organizationId}`,
      {
        body: JSON.stringify({ syncPaused: true }),
        headers: { ...otherDevice, "content-type": "application/json" },
        method: "PUT",
      },
    );
    expect(paused.status).toBe(200);
    await waitForFrame(
      socket.frames,
      (frame) => field(frame, "type") === "organization_memberships_changed",
      "memberships hint",
    );
    const changed = await listedRevision();
    expect(changed).not.toBe(initial);
    expect(await acknowledged("after-change", initial)).toEqual({
      type: "known_containers_ack",
      declarationId: "after-change",
      containerIds: [],
      organizationMembershipsRevision: changed,
    });

    socket.close(1000, "done");
  }, 120_000);
});
