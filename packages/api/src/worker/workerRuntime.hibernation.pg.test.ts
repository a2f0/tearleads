import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { startHibernatingWorker } from "../../test/helpers/hibernatingWorker";
import {
  buildRootGrantRequest,
  registeredRoot,
} from "../../test/helpers/keyingWriterProjectionKit";
import {
  attachWorkerLogs,
  databaseKind,
  expectJson,
  field,
  loginThroughWorker,
  openRealtimeSocket,
  postJson,
  START_TIMEOUT_MS,
  stringField,
  waitForFrame,
} from "../../test/helpers/localWorker";
import { registerUser } from "../../test/helpers/registerUser";

type HibernatingWorker = Awaited<ReturnType<typeof startHibernatingWorker>>;
type RealtimeSocket = Awaited<ReturnType<typeof openRealtimeSocket>>;

async function barrier(socket: RealtimeSocket, declarationId: string) {
  socket.socket.send(
    JSON.stringify({
      type: "known_containers.add",
      declarationId,
      containerIds: [],
    }),
  );
  await waitForFrame(
    socket.frames,
    (frame) => field(frame, "declarationId") === declarationId,
    "publication barrier",
  );
}

async function declareSingleContainerInterest(
  socket: RealtimeSocket,
  declarationId: string,
  containerId: string,
  label: string,
) {
  socket.socket.send(
    JSON.stringify({
      type: "known_containers",
      declarationId,
      containerIds: [containerId],
    }),
  );
  return waitForFrame(
    socket.frames,
    (frame) => field(frame, "declarationId") === declarationId,
    label,
  );
}

async function publishAndExpectResync(input: {
  readonly containerId: string;
  readonly label: string;
  readonly message: Record<string, unknown>;
  readonly socket: RealtimeSocket;
  readonly worker: HibernatingWorker;
}) {
  await input.worker.command({
    kind: "publish",
    message: JSON.stringify(input.message),
  });
  expect(
    await waitForFrame(
      input.socket.frames,
      (frame) => field(frame, "type") === "resync_required",
      input.label,
    ),
  ).toEqual({ type: "resync_required", containerIds: [input.containerId] });
}

describe.skipIf(databaseKind !== "postgres")(
  "Worker runtime hibernation",
  () => {
    let worker: Awaited<ReturnType<typeof startHibernatingWorker>>;
    beforeAll(async () => {
      worker = await startHibernatingWorker();
      attachWorkerLogs(worker.logs);
    }, START_TIMEOUT_MS + 10_000);
    afterAll(async () => {
      await worker?.stop();
    });

    test("a publish wakes sockets with distinct interest and logout still closes them", async () => {
      const { owner: user, root: firstRoot } = await registeredRoot();
      const firstId = firstRoot.kekState.containerId;
      const { owner, root: secondRoot } = await registeredRoot();
      const secondId = secondRoot.kekState.containerId;
      expect(secondId).not.toBe(firstId);
      await expectJson(
        await postJson(
          `${worker.origin}/containers/${secondId}/share`,
          await buildRootGrantRequest({
            previous: secondRoot.bundle,
            previousKekState: secondRoot.kekState,
            recipient: user,
            signer: owner,
          }),
          {
            authorization: `Bearer ${await loginThroughWorker(worker.origin, owner)}`,
          },
        ),
        200,
      );
      const token = await loginThroughWorker(worker.origin, user);
      const a = await openRealtimeSocket(worker.origin, token);
      const b = await openRealtimeSocket(worker.origin, token);
      for (const [socket, id] of [
        [a, firstId],
        [b, secondId],
      ] as const) {
        const ack = await declareSingleContainerInterest(
          socket,
          id,
          id,
          "declaration acknowledgement",
        );
        expect(field(ack, "containerIds")).toEqual([id]);
      }
      await worker.command({ kind: "hibernate" });
      expect(a.socket.readyState).toBe(WebSocket.OPEN);
      expect(b.socket.readyState).toBe(WebSocket.OPEN);
      // The server event is the first event after eviction. No client message
      // reconstructs routing; the session cache contains only b's distinct interest.
      await publishAndExpectResync({
        containerId: firstId,
        label: "restored interest invalidation",
        message: { type: "access_changed", containerId: firstId },
        socket: a,
        worker,
      });
      // An acknowledgement is an ordering barrier for the negative assertion.
      await barrier(b, "after-first");
      expect(
        b
          .frames()
          .some((frame) => JSON.stringify(frame).includes("resync_required")),
      ).toBe(false);
      await worker.command({ kind: "hibernate" });
      await publishAndExpectResync({
        containerId: secondId,
        label: "second socket invalidation",
        message: { type: "access_changed", containerId: secondId },
        socket: b,
        worker,
      });
      await worker.command({ kind: "hibernate" });
      const logout = await postJson(
        `${worker.origin}/auth/logout`,
        {},
        { authorization: `Bearer ${token}` },
      );
      expect(logout.status).toBe(200);
      expect((await a.closed).code).toBe(1008);
      expect((await b.closed).code).toBe(1008);
    }, 120_000);
    test("a durable alarm wakes an idle hub and closes an expired session", async () => {
      const user = createTestUser();
      await registerUser(user);
      // The durable alarm runs on workerd's real clock, which no fake timer
      // reaches. The check must fall due only after the second eviction, or the
      // waking publish or the still-resident hub closes the socket instead. A
      // loaded runner can spend any fixed delay on the commands in between, so
      // an attempt that outlasts its delay retries with a longer one.
      for (const delayMs of [1_000, 4_000, 16_000]) {
        const token = await loginThroughWorker(worker.origin, user);
        const socket = await openRealtimeSocket(worker.origin, token);
        // Deleting the session without publication models natural expiry or a
        // missed revocation. Bring its persisted check forward to keep the test short.
        await worker.command({ kind: "expire-session", token });
        const checkAt = Date.now() + delayMs;
        await worker.command({ kind: "schedule-session-check", checkAt });
        await worker.command({ kind: "hibernate" });
        await worker.command({ kind: "publish", message: "{}" });
        // Persist the earlier check, then evict again: only the durable alarm
        // can wake the object, with no intervening request or resident timer.
        await worker.command({ kind: "hibernate" });
        if (Date.now() >= checkAt) {
          socket.close(1000, "retry");
          continue;
        }
        expect(socket.socket.readyState).toBe(WebSocket.OPEN);
        const closed = await Promise.race([
          socket.closed,
          Bun.sleep(delayMs + 10_000).then(() => {
            throw new Error("Durable alarm did not close expired session");
          }),
        ]);
        expect(closed.code).toBe(1008);
        expect(closed.reason).toBe("Session ended");
        return;
      }
      throw new Error("Hibernation commands outlasted every check delay");
    }, 60_000);

    test("expired proofs are evicted before routing the event that wakes the hub", async () => {
      const { owner: user, root } = await registeredRoot();
      const id = root.kekState.containerId;
      const socket = await openRealtimeSocket(
        worker.origin,
        await loginThroughWorker(worker.origin, user),
      );
      await declareSingleContainerInterest(
        socket,
        "proof",
        id,
        "proof acknowledgement",
      );
      await worker.command({ kind: "expire-proofs" });
      await worker.command({ kind: "hibernate" });
      await publishAndExpectResync({
        containerId: id,
        label: "expired proof invalidation",
        message: {
          type: "document_update_created",
          documentId: "must-not-leak",
          containerIds: [id],
        },
        socket,
        worker,
      });
      await barrier(socket, "after-expired-proof");
      expect(
        socket
          .frames()
          .some((frame) => JSON.stringify(frame).includes("must-not-leak")),
      ).toBe(false);
      expect(socket.socket.readyState).toBe(WebSocket.OPEN);
      socket.close(1000, "done");
    }, 30_000);

    test("hibernation retains the per-session socket limit", async () => {
      const user = createTestUser();
      await registerUser(user);
      const token = await loginThroughWorker(worker.origin, user);
      const sockets: Array<Awaited<ReturnType<typeof openRealtimeSocket>>> = [];
      try {
        for (let count = 0; count < 8; count++)
          sockets.push(await openRealtimeSocket(worker.origin, token));
        await worker.command({ kind: "hibernate" });
        const ticket = await expectJson(
          await fetch(`${worker.origin}/auth/ws-ticket`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          }),
          200,
        );
        const rejected = await fetch(
          `${worker.origin}/events?ticket=${stringField(ticket, "ticket")}`,
          { headers: { upgrade: "websocket", connection: "upgrade" } },
        );
        expect(rejected.status).toBe(429);
        expect(await rejected.text()).toBe("Too many sockets for this session");
      } finally {
        for (const socket of sockets) socket.close(1000, "done");
      }
    }, 30_000);
  },
);
