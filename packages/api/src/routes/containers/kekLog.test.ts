import { expect, test } from "bun:test";
import {
  type ContainerKekPredecessorBridge,
  computeContainerKekMaterialId,
  unwrapContainerKekPredecessorBridge,
} from "@tearleads/crypto";
import {
  type ContainerKekLogResponse,
  isContainerKekLogResponse,
} from "@tearleads/validators/response";
import { shareRoot } from "../../../test/helpers/blobs/staleBundleHealKit";
import {
  getKekLog,
  readKekLog,
  rotateRootTwice,
  servesEnvelopeTo,
  wrapField,
} from "../../../test/helpers/containers/containerKekLog";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import { registeredRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { buildRootRevokeRequest } from "../../../test/helpers/keyingWriterProjectionRevoke";
import { registeredUser } from "../../../test/helpers/registerUser";

async function expectKeyringForEpoch(input: {
  readonly afterKeyEpoch: number;
  readonly containerId: string;
  readonly expectedKeyring: unknown;
  readonly keyringForEpoch: number;
  readonly token: string;
}) {
  const page = await readKekLog(
    input.containerId,
    input.token,
    `?keyringForEpoch=${input.keyringForEpoch}&afterKeyEpoch=${input.afterKeyEpoch}`,
  );
  expect(page.epochs[0]?.keyring).toEqual(
    input.expectedKeyring as ContainerKekLogResponse["epochs"][number]["keyring"],
  );
  return page;
}

test("GET /containers/:containerId/kek-log serves the full rotation log ascending", async () => {
  const owner = await registeredUser();
  const { firstRekey, root, secondRekey } = await rotateRootTwice(owner);

  const response = await getKekLog(
    root.kekState.containerId,
    owner.token,
    "?include=keyrings",
  );
  expect(response.status).toBe(200);
  const log = (await response.json()) as ContainerKekLogResponse;
  expect(isContainerKekLogResponse(log)).toBe(true);
  expect(log.containerId).toBe(root.kekState.containerId);
  expect(log.epochs.map((epoch) => epoch.containerKeyEpoch)).toEqual([1, 2, 3]);

  // Without the opt-in, the log stays O(epochs): bridges and wraps only.
  const defaultLog = await readKekLog(root.kekState.containerId, owner.token);
  expect(defaultLog.epochs.every((epoch) => epoch.keyring === null)).toBe(true);
  expect(defaultLog.epochs.map((epoch) => epoch.bridge === null)).toEqual([
    true,
    false,
    false,
  ]);
  expect(log.epochs.map((epoch) => epoch.containerKeyEpochId)).toEqual([
    root.kekState.containerKeyEpochId,
    firstRekey.kekState.containerKeyEpochId,
    secondRekey.kekState.containerKeyEpochId,
  ]);

  const [initial, second, third] = log.epochs;
  // The initial epoch predates every rotation: no bridge, nothing to seal.
  expect(initial?.bridge).toBeNull();
  expect(initial?.keyring).toBeNull();
  expect(second?.bridge).toMatchObject({
    containerId: root.kekState.containerId,
    predecessorContainerKeyEpochId: root.kekState.containerKeyEpochId,
    successorContainerKeyEpochId: firstRekey.kekState.containerKeyEpochId,
  });
  // Keyrings are served one per request, for the page's first epoch, so the
  // epoch-2 keyring comes from a cursor positioned at it.
  const atEpoch2 = await expectKeyringForEpoch({
    afterKeyEpoch: 1,
    containerId: root.kekState.containerId,
    expectedKeyring: firstRekey.request.keyring,
    keyringForEpoch: 2,
    token: owner.token,
  });
  expect(atEpoch2.epochs.slice(1).every((e) => e.keyring === null)).toBe(true);
  expect(third?.bridge).toMatchObject({
    predecessorContainerKeyEpochId: firstRekey.kekState.containerKeyEpochId,
    successorContainerKeyEpochId: secondRekey.kekState.containerKeyEpochId,
  });
  await expectKeyringForEpoch({
    afterKeyEpoch: 2,
    containerId: root.kekState.containerId,
    expectedKeyring: secondRekey.request.keyring,
    keyringForEpoch: 3,
    token: owner.token,
  });

  // The severed-bridge backstop: every epoch retains its recipient
  // envelopes (group-addressed here, since root access flows through the
  // Admins principal), so a member present at a historical epoch can recover
  // its KEK from their envelope independent of every later bridge. The
  // client-side journey with direct user wraps and real KEM decapsulation
  // lives in client-sdk rekey.test.ts.
  for (const epoch of log.epochs) {
    expect(
      epoch.wraps.some(
        (wrap) =>
          wrapField(wrap, "containerKeyEpochId") ===
            epoch.containerKeyEpochId &&
          typeof wrapField(wrap, "wrappedKey") === "string" &&
          typeof wrapField(wrap, "kemCipherText") === "string",
      ),
    ).toBe(true);
  }
  expect(
    log.epochs.every((epoch) =>
      epoch.wraps.every((wrap) => wrapField(wrap, "recipientKind") === "group"),
    ),
  ).toBe(true);
  // Bounded by construction: this container fits one page.
  expect(log.hasMore).toBe(false);
  // At most one keyring per request, for the page's first epoch — a page of
  // multi-megabyte keyrings would be quadratic in rotation count.
  expect(log.epochs.filter((epoch) => epoch.keyring !== null).length).toBe(0);
});

test("the kek-log bridges rebuild every predecessor key from the current KEK", async () => {
  const owner = await registeredUser();
  const { firstRekey, root, secondRekey } = await rotateRootTwice(owner);

  const response = await getKekLog(root.kekState.containerId, owner.token);
  expect(response.status).toBe(200);
  const log = (await response.json()) as ContainerKekLogResponse;

  // Rebuild journey: from the current KEK, each bridge decrypts its immediate
  // predecessor, so walking the log newest-to-oldest recovers the chain.
  let successorKey = secondRekey.plaintextKek;
  const recoveredKeys: Uint8Array[] = [];
  for (const epoch of [...log.epochs].reverse()) {
    if (epoch.bridge === null) {
      expect(epoch.containerKeyEpoch).toBe(1);
      continue;
    }
    const predecessorKey = await unwrapContainerKekPredecessorBridge({
      bridge: epoch.bridge as unknown as ContainerKekPredecessorBridge,
      successorContainerKey: successorKey,
    });
    recoveredKeys.push(predecessorKey);
    successorKey = predecessorKey;
  }

  expect(recoveredKeys).toEqual([
    firstRekey.plaintextKek,
    // The registration helper discards the epoch-1 plaintext, so the first
    // rotation bridged stand-in material; it is still the exact bytes the
    // rotation's keyring committed for epoch 1.
    ...(firstRekey.keyringEntries[0]
      ? [firstRekey.keyringEntries[0].keyMaterial]
      : []),
  ]);
  // Recovered real material recomputes its committed epoch id.
  const recomputedEpochId = await computeContainerKekMaterialId({
    containerId: root.kekState.containerId,
    keyEpoch: 2,
    keyMaterial: firstRekey.plaintextKek,
  });
  expect<string>(recomputedEpochId).toBe(
    firstRekey.kekState.containerKeyEpochId,
  );
});

test("GET /containers/:containerId/kek-log requires authentication", async () => {
  const { root } = await registeredRoot();

  const response = await getKekLog(root.kekState.containerId);
  expect(response.status).toBe(401);
});

test("GET /containers/:containerId/kek-log rejects non-members", async () => {
  const { root } = await registeredRoot();
  const outsider = await registeredUser();

  const response = await getKekLog(root.kekState.containerId, outsider.token);
  // Matches the writer-projection route's non-member rejection.
  expect(response.status).toBe(403);
});

test("GET /containers/:containerId/kek-log returns 404 for unknown containers", async () => {
  const owner = await registeredUser();

  const response = await getKekLog(crypto.randomUUID(), owner.token);
  expect(response.status).toBe(404);
});

test("the kek-log pages from a cursor and reports more", async () => {
  const owner = await registeredUser();
  const { root, secondRekey } = await rotateRootTwice(owner);

  // Walk with an explicit cursor: after epoch 1, epochs 2 and 3 remain.
  const response = await getKekLog(
    root.kekState.containerId,
    owner.token,
    "?afterKeyEpoch=1",
  );
  expect(response.status).toBe(200);
  const page = (await response.json()) as ContainerKekLogResponse;
  expect(isContainerKekLogResponse(page)).toBe(true);
  expect(page.epochs.map((epoch) => epoch.containerKeyEpoch)).toEqual([2, 3]);
  expect(page.hasMore).toBe(false);
  expect(page.epochs.at(-1)?.containerKeyEpochId).toBe(
    secondRekey.kekState.containerKeyEpochId,
  );

  // A cursor past the head serves nothing rather than erroring.
  const emptyPage = await readKekLog(
    root.kekState.containerId,
    owner.token,
    "?afterKeyEpoch=99",
  );
  expect(emptyPage.epochs).toEqual([]);
  expect(emptyPage.hasMore).toBe(false);

  for (const query of [
    "?afterKeyEpoch=not-a-number",
    "?afterKeyEpoch=0",
    "?keyringForEpoch=65537",
  ]) {
    const invalid = await getKekLog(
      root.kekState.containerId,
      owner.token,
      query,
    );
    expect(invalid.status).toBe(400);
  }
});

test("the kek-log discloses no other member's envelopes", async () => {
  const { owner, root } = await registeredRoot();
  const second = await registeredUser();

  // Grant the second user access, so the container retains a direct envelope
  // addressed to somebody other than the requester.
  await shareRoot({ owner, recipient: second, root });

  const log = await readKekLog(root.kekState.containerId, owner.token);

  // The second member's direct envelope exists but is never served.
  expect(servesEnvelopeTo(log, second.userId)).toBe(false);

  // Every served envelope is one this requester could use as an anchor:
  // their own direct wrap, or a principal wrap whose id current readers
  // already see in the signed manifests on their access path. Another
  // member's user envelope is never disclosed.
  for (const epoch of log.epochs) {
    for (const wrap of epoch.wraps) {
      const kind = wrapField(wrap, "recipientKind");
      expect(
        kind === "user" || kind === "group" || kind === "organization",
      ).toBe(true);
      if (kind === "user") {
        expect(wrapField(wrap, "recipientId")).toBe(owner.userId);
      }
    }
  }
});

test("the kek-log omits a removed member's retained envelope", async () => {
  const { owner, root } = await registeredRoot();
  const removed = await registeredUser();

  // Grant, then revoke. The revoked member's envelope is RETAINED — that is
  // the protocol invariant — so it is exactly the disclosure this filter
  // exists to prevent.
  const granted = await shareRoot({ owner, recipient: removed, root });

  // Revoke: the epoch rotates and the removed member's OLD envelope stays
  // retained, which is the post-revocation disclosure this filter prevents.
  const revokeResponse = await postJson({
    path: `/containers/${root.kekState.containerId}/revoke`,
    request: await buildRootRevokeRequest({
      previous: granted.accessManifest,
      previousKekState: root.kekState,
      revokedUser: removed,
      signer: owner,
    }),
    token: owner.token,
  });
  expect(revokeResponse.status).toBe(200);

  const log = await readKekLog(root.kekState.containerId, owner.token);

  // The removed member's retained envelope is never served here.
  expect(servesEnvelopeTo(log, removed.userId)).toBe(false);
  for (const epoch of log.epochs) {
    for (const wrap of epoch.wraps) {
      if (wrapField(wrap, "recipientKind") === "user") {
        expect(wrapField(wrap, "recipientId")).toBe(owner.userId);
      }
    }
  }
}, 20_000);

test("the kek-log serves only parents this container inherited from", async () => {
  const { owner, root } = await registeredRoot();

  const log = await readKekLog(root.kekState.containerId, owner.token);

  // A root inherits from nothing, so no parent-container envelope may be
  // served for it. The scope is derived from this container's own epochs,
  // which is what keeps a moved container's OLD parent in scope while
  // unrelated containers stay out.
  for (const epoch of log.epochs) {
    expect(epoch.parentContainerKeyEpochId).toBeNull();
    expect(
      epoch.wraps.some(
        (wrap) => wrapField(wrap, "recipientKind") === "container",
      ),
    ).toBe(false);
  }
});
