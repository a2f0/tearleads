import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userDeviceStates, userDevices } from "@tearleads/api-shared/schema";
import { generateUserDeviceKeys } from "@tearleads/crypto";
import type {
  CommitUserDeviceStateResponse,
  UserDeviceChainResponse,
  UserDeviceKeysResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { authorDeviceChange } from "../../../test/helpers/userDeviceChain";
import { createRouteApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { witnessCurrentFrontierForTest } from "../../workflows/transparency/sequencerWitness.testFixtures";

describe("Gate 3 Slice 5 device-state transparencyProof serving", () => {
  test("serves Rust-verified proofs across GET chain, GET keys, and PUT commit with 400/503/empty-chain handling", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s5-dev", 0x41);
    const alice = await registerActorInTransparencyLog(provisioned.logId);

    // Malformed X-Tearleads-Known-Checkpoints fails closed with 400.
    const badRes = await app.request(`/auth/device-states/${alice.userId}`, {
      headers: transparencyAuthHeaders(alice.token, {
        [provisioned.logId]: { seenTreeSize: 1, witnessedTreeSize: 3 },
      }),
    });
    expect(badRes.status).toBe(400);

    // Cold-start GET /auth/device-states/:userId auto-drains and proves v1.
    const chainRes1 = await app.request(`/auth/device-states/${alice.userId}`, {
      headers: transparencyAuthHeaders(alice.token),
    });
    expect(chainRes1.status, await chainRes1.clone().text()).toBe(200);
    const chain1 = (await chainRes1.json()) as UserDeviceChainResponse;
    expect(chain1.head?.version).toBe(1);
    const b1 = await verifyProofEnvelopeInRust({
      envelope: chain1.transparencyProof,
      minInclusions: 1,
      provisioned,
      witness,
    });

    const s1 = {
      root: b1.currentCheckpoint.logRoot,
      size: b1.currentCheckpoint.treeSize,
    };
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T13:02:00.000Z"),
    );

    // Enroll a second device via PUT /auth/device-state and verify consistency from S1.
    const authored = await authorDeviceChange(alice, {
      add: generateUserDeviceKeys(),
      signedAt: "2026-12-29T13:03:00.000Z",
    });

    const pinned = {
      [provisioned.logId]: {
        seenTreeSize: s1.size,
        witnessedTreeSize: s1.size,
      },
    };
    const commitRes = await app.request("/auth/device-state", {
      body: JSON.stringify(authored.bundle),
      headers: transparencyAuthHeaders(alice.token, pinned, true),
      method: "PUT",
    });
    expect(commitRes.status, await commitRes.clone().text()).toBe(200);
    const committed = (await commitRes.json()) as CommitUserDeviceStateResponse;
    expect(committed.head.version).toBe(2);
    const b2 = await verifyProofEnvelopeInRust({
      envelope: committed.transparencyProof,
      minInclusions: 1,
      pinnedSeen: s1,
      pinnedWitnessed: s1,
      provisioned,
      witness,
    });
    expect(b2.clientConsistencyProof.length).toBeGreaterThan(0);

    // GET /auth/device-state/keys returns verified proof covering head v2.
    const keysRes = await app.request("/auth/device-state/keys", {
      headers: transparencyAuthHeaders(alice.token, pinned),
    });
    expect(keysRes.status, await keysRes.clone().text()).toBe(200);
    const keysBody = (await keysRes.json()) as UserDeviceKeysResponse;
    expect(keysBody.head.version).toBe(2);
    await verifyProofEnvelopeInRust({
      envelope: keysBody.transparencyProof,
      minInclusions: 1,
      pinnedSeen: s1,
      pinnedWitnessed: s1,
      provisioned,
      witness,
    });

    // GET /auth/device-states/:userId proves both v1 and v2 links.
    const chainRes2 = await app.request(`/auth/device-states/${alice.userId}`, {
      headers: transparencyAuthHeaders(alice.token, pinned),
    });
    expect(chainRes2.status).toBe(200);
    const chain2 = (await chainRes2.json()) as UserDeviceChainResponse;
    expect(chain2.links).toHaveLength(2);
    const b3 = await verifyProofEnvelopeInRust({
      envelope: chain2.transparencyProof,
      minInclusions: 2,
      pinnedSeen: s1,
      pinnedWitnessed: s1,
      provisioned,
      witness,
    });
    expect(b3.inclusions).toHaveLength(2);

    // Missing active log maps to 503 (never 404).
    const badLogApp = createRouteApp({
      runtime: {
        ...getDefaultApiServiceRuntime(),
        transparencyLogId: "transparency.tearleads.com/v1/test/missing-dev-log",
      },
    });
    expect(
      (
        await badLogApp.request(`/auth/device-states/${alice.userId}`, {
          headers: transparencyAuthHeaders(alice.token),
        })
      ).status,
    ).toBe(503);

    // User with no device chain omits transparencyProof cleanly.
    const bob = await registerActorInTransparencyLog(provisioned.logId);
    await db.delete(userDevices).where(eq(userDevices.userId, bob.userId));
    await db
      .delete(userDeviceStates)
      .where(eq(userDeviceStates.userId, bob.userId));
    const emptyRes = await app.request(`/auth/device-states/${bob.userId}`, {
      headers: transparencyAuthHeaders(alice.token),
    });
    expect(emptyRes.status).toBe(200);
    const emptyBody = (await emptyRes.json()) as UserDeviceChainResponse;
    expect(emptyBody.head).toBeNull();
    expect(emptyBody.transparencyProof).toBeUndefined();
  });
});
