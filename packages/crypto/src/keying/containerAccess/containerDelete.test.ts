import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { createVerifiedContainerAccessEvent } from "../access/accessEvent.testFixtures";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import type {
  ContainerAccessLevel,
  ContainerDirectGrant,
  VerifiedContainerAccessManifest,
} from "../index";
import {
  normalizeContainerDeleteAccessEventBody,
  verifyContainerDeleteEvent,
} from "../index";
import { createContainerManifestFixture } from "./containerAccess.testFixtures";
import { rootState, verified } from "./containerAccessVectors.testFixtures";

afterEach(() => {
  mock.restore();
});

const user = (
  subjectId: string,
  accessLevel: ContainerAccessLevel,
): ContainerDirectGrant => ({ subjectType: "user", subjectId, accessLevel });

async function pathGranting(
  rootGrants: readonly ContainerDirectGrant[],
): Promise<readonly VerifiedContainerAccessManifest[]> {
  const root = await createContainerManifestFixture({
    containerId: "container-root",
    directGrants: [user("owner", "admin"), ...rootGrants],
    signerUserId: "owner",
  });
  const child = await createContainerManifestFixture({
    containerId: "container-child",
    directGrants: [],
    parentContainerId: root.state.containerId,
    parentManifestHash: root.manifestHash,
    signerUserId: "owner",
  });
  return [root, child];
}

/** The deletion of the last container of `path`, signed by `signerUserId`. */
async function signDeletion(
  path: readonly VerifiedContainerAccessManifest[],
  signerUserId: string,
) {
  const hashes = path.map(({ manifestHash }) => manifestHash);
  const container = path.at(-1);
  if (!container) throw new Error("A deletion needs a path");
  const { containerId, organizationId } = container.state;
  const event = await createVerifiedContainerAccessEvent({
    body: {
      authorizingContainerManifestHashes: hashes,
      eventType: "container.delete",
    },
    dependencyManifestHashes: [...hashes].sort(),
    objectId: containerId,
    organizationId,
    previousManifestHash: container.manifestHash,
    signer: generateSigningSeedAndKeyPair(),
    signerUserId,
  });
  return {
    authorizingContainerPath: path,
    event,
    expectedContainerId: containerId,
  };
}

test("only an admin of a folder signs its deletion", async () => {
  const path = await pathGranting([
    user("reader", "read"),
    user("writer", "write"),
    user("helper", "admin"),
  ]);
  for (const signer of ["reader", "writer", "stranger"]) {
    const denied = await verifyContainerDeleteEvent(
      await signDeletion(path, signer),
    );
    expectVerificationError(denied, "unauthorized");
  }
  for (const signer of ["owner", "helper"]) {
    const input = await signDeletion(path, signer);
    expect(await verifyContainerDeleteEvent(input)).toEqual({
      ok: true,
      value: input.event,
    });
  }
});

test("a path too long to cross whole still says who may delete", async () => {
  // Either folder still crosses alone.
  const many = Array.from({ length: 4500 }, (_, index) =>
    user(`user-${String(index).padStart(5, "0")}`, "read"),
  );
  const root = verified(
    { ...rootState, directGrants: [user("helper", "admin"), ...many] },
    "b1",
  );
  const child = verified(
    {
      ...rootState,
      containerId: "container-child",
      directGrants: many,
      parentContainerId: rootState.containerId,
      parentManifestHash: root.manifestHash,
    },
    "b2",
  );
  const path = [root, child] as unknown as VerifiedContainerAccessManifest[];
  const answers = spyOn(containerKeyingClient, "resolveContainerPathAccess");
  const allowed = await verifyContainerDeleteEvent(
    await signDeletion(path, "helper"),
  );
  expect(allowed.ok).toBe(true);
  expect(answers).toHaveBeenCalled();
  expectVerificationError(
    await verifyContainerDeleteEvent(await signDeletion(path, "user-00007")),
    "unauthorized",
  );
  // Malformed events on a long path still produce refusals, not TypeErrors.
  const valid = await signDeletion(path, "helper");
  const missingInnerEvent = {
    ...valid,
    event: { ...valid.event, event: undefined },
  } as unknown as Parameters<typeof verifyContainerDeleteEvent>[0];
  expectVerificationError(
    await verifyContainerDeleteEvent(missingInnerEvent),
    "invalid_domain",
  );
  const missingEvent = {
    ...valid,
    event: undefined,
  } as unknown as Parameters<typeof verifyContainerDeleteEvent>[0];
  const missingResult = await verifyContainerDeleteEvent(missingEvent);
  expectVerificationError(missingResult, "invalid_shape");
  if (!missingResult.ok) {
    expect(missingResult.error.message).toContain(
      "container.delete event body must be a plain object",
    );
  }
});

test("a deletion's body names its path and nothing else", () => {
  const body = {
    authorizingContainerManifestHashes: ["a1".repeat(32), "0b".repeat(32)],
    eventType: "container.delete" as const,
  };
  // The path keeps its order, root first.
  expect(normalizeContainerDeleteAccessEventBody(body)).toEqual(body);
  expect(() =>
    normalizeContainerDeleteAccessEventBody({ ...body, containerId: "c" }),
  ).toThrow();
});
