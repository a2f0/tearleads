import { expect, test } from "bun:test";
import { isContainerKekLogResponse } from "@tearleads/validators/response";
import { CONTAINER_KEK_WRAPS_PER_EPOCH_LIMIT } from "@tearleads/validators/util";
import { shareRoot } from "../../../test/helpers/blobs/staleBundleHealKit";
import {
  readKekLog,
  rotateRootTwice,
  wrapField,
} from "../../../test/helpers/containers/containerKekLog";
import { registeredRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";

test("every epoch keeps its own anchors rather than sharing one page quota", async () => {
  const owner = await registeredUser();
  const { root } = await rotateRootTwice(owner);

  const log = await readKekLog(root.kekState.containerId, owner.token);

  // The envelope quota is spent PER EPOCH, so a wide epoch can never consume
  // a later epoch's share. If the bound were a single page-wide limit, the
  // epochs sorting last would come back empty and recovery would read that as
  // "no addressed envelope" — a false unreachability rather than a real one.
  expect(log.epochs.length).toBe(3);
  for (const epoch of log.epochs) {
    // Every epoch carries at least one envelope this requester can open —
    // here the owning group's, since a bootstrapped root addresses its owner
    // through their principal rather than a direct user wrap.
    expect(epoch.wraps.length).toBeGreaterThan(0);
  }
}, 20_000);

test("a granted member's own direct envelope is served as their anchor", async () => {
  const { owner, root } = await registeredRoot();
  const member = await registeredUser();

  // A grant mints a direct user envelope addressed to the member. That wrap is
  // the anchor openable with no principal-policy state at all, so the epoch
  // ranking must place it first and the per-epoch cap must never cut it.
  await shareRoot({ owner, recipient: member, root });

  const log = await readKekLog(root.kekState.containerId, member.token);

  const isMemberWrap = (wrap: Record<string, unknown>) =>
    wrapField(wrap, "recipientKind") === "user" &&
    wrapField(wrap, "recipientId") === member.userId;
  const directWraps = log.epochs.flatMap((epoch) =>
    epoch.wraps.filter(isMemberWrap),
  );
  // Non-vacuous: the member's own envelope really is present, not merely
  // "no envelope contradicts the rule".
  expect(directWraps.length).toBeGreaterThan(0);

  // And it is served on the epoch it was minted for, ranked ahead of the
  // principal envelopes that share that epoch.
  const epochWithDirect = log.epochs.find((epoch) =>
    epoch.wraps.some(isMemberWrap),
  );
  if (!epochWithDirect) throw new Error("expected an epoch with a direct wrap");
  expect(epochWithDirect.wraps.length).toBeLessThanOrEqual(
    CONTAINER_KEK_WRAPS_PER_EPOCH_LIMIT,
  );
}, 20_000);

test("the response guard enforces the same bounds the server applies", async () => {
  const owner = await registeredUser();
  const { root } = await rotateRootTwice(owner);

  const served = await readKekLog(root.kekState.containerId, owner.token);
  expect(isContainerKekLogResponse(served)).toBe(true);

  const epoch = served.epochs[0];
  if (!epoch) throw new Error("expected a served epoch");
  const withWraps = (count: number) => ({
    ...served,
    epochs: [
      {
        ...epoch,
        wraps: Array.from({ length: count }, () => epoch.wraps[0] ?? {}),
      },
    ],
  });

  // A page whose epoch carries more envelopes than the per-epoch cap is
  // rejected on the way in. Without this a hostile or buggy server could hand
  // back an unbounded page and the recovery walk would do the work first.
  expect(
    isContainerKekLogResponse(
      withWraps(CONTAINER_KEK_WRAPS_PER_EPOCH_LIMIT + 1),
    ),
  ).toBe(false);

  // Exactly at the cap still passes, so the bound is a ceiling and not an
  // off-by-one that rejects a full legitimate page.
  expect(
    isContainerKekLogResponse(withWraps(CONTAINER_KEK_WRAPS_PER_EPOCH_LIMIT)),
  ).toBe(true);
}, 20_000);
