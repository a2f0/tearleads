import { expect, test } from "bun:test";
import { recordHealRefused } from "../../../../data/documents/shared/sync/healCatchUp";
import { recordDocumentPeerRestoreParked } from "./peerRestorePark";
import {
  isDocumentStorePullOwed,
  resetDocumentStoreQueuedWriteDeferral,
  settleDocumentStoreQueuedWriteDeferralAfterSync,
  shouldDeferDocumentStoreQueuedWrites,
} from "./queuedWriteDeferral";

function settle(
  state: object,
  pass: {
    /** The heal's baseline committed, whatever else the request held. */
    readonly acceptedRecoveryBaseline?: boolean;
    readonly pullComplete: boolean;
    /** A pass that withheld nothing and still settled no queued write. */
    readonly sentNoWrites?: boolean;
    readonly writesDeferred: boolean;
  },
): boolean {
  const settledNothing = pass.writesDeferred || pass.sentNoWrites === true;
  return settleDocumentStoreQueuedWriteDeferralAfterSync({
    acceptedRecoveryBaseline: pass.acceptedRecoveryBaseline === true,
    outgoingUpdateCount: settledNothing ? 0 : 1,
    pullComplete: pass.pullComplete,
    pullPage: { throughUpdateCount: 1, throughUpdateId: null },
    settledPendingUpdateCount: settledNothing ? 0 : 1,
    state,
    writesDeferred: pass.writesDeferred,
  });
}

test("a refused heal defers queued writes until one pull drains", () => {
  const state = {};
  expect(shouldDeferDocumentStoreQueuedWrites(state)).toBe(false);

  expect(recordHealRefused(state)).toBe(true);
  expect(shouldDeferDocumentStoreQueuedWrites(state)).toBe(true);
  expect(isDocumentStorePullOwed(state)).toBe(true);

  // A page of a longer pull settles nothing: the writes stay deferred.
  expect(settle(state, { pullComplete: false, writesDeferred: true })).toBe(
    false,
  );
  expect(shouldDeferDocumentStoreQueuedWrites(state)).toBe(true);

  // The drained pull owes the pass that sends the writes and heals.
  expect(settle(state, { pullComplete: true, writesDeferred: true })).toBe(
    true,
  );
  expect(shouldDeferDocumentStoreQueuedWrites(state)).toBe(false);
  expect(isDocumentStorePullOwed(state)).toBe(false);

  // Refused again straight after the pull: terminal, and nothing is re-armed.
  expect(recordHealRefused(state)).toBe(false);
  expect(isDocumentStorePullOwed(state)).toBe(true);

  // The write pass that lands starts over: a later refusal pulls again.
  expect(settle(state, { pullComplete: true, writesDeferred: true })).toBe(
    true,
  );
  expect(settle(state, { pullComplete: true, writesDeferred: false })).toBe(
    false,
  );
  expect(recordHealRefused(state)).toBe(true);
});

test("a peer-restore park and a refused heal settle on the same pass", () => {
  const state = {};
  expect(recordDocumentPeerRestoreParked(state)).toBe(true);
  expect(recordHealRefused(state)).toBe(true);

  // The heal's pull drained, but the park still withholds the writes.
  expect(settle(state, { pullComplete: true, writesDeferred: true })).toBe(
    true,
  );
  expect(shouldDeferDocumentStoreQueuedWrites(state)).toBe(true);
  expect(isDocumentStorePullOwed(state)).toBe(false);

  resetDocumentStoreQueuedWriteDeferral(state);
  expect(shouldDeferDocumentStoreQueuedWrites(state)).toBe(false);
  expect(recordHealRefused(state)).toBe(true);
});

// A revalidation or an attachment pull sends no queued write and withholds
// none. It must not pass for the write pass that starts the machine over.
test("a pass that sends no writes counts only as a pull", () => {
  const state = {};
  expect(recordHealRefused(state)).toBe(true);

  // A page of a longer pull leaves the pull owed.
  expect(
    settle(state, {
      pullComplete: false,
      sentNoWrites: true,
      writesDeferred: false,
    }),
  ).toBe(false);
  expect(isDocumentStorePullOwed(state)).toBe(true);

  // Drained, it is the pull the heal waited for.
  expect(
    settle(state, {
      pullComplete: true,
      sentNoWrites: true,
      writesDeferred: false,
    }),
  ).toBe(true);
  expect(isDocumentStorePullOwed(state)).toBe(false);

  // Another such pass does not start over: a heal refused now is terminal.
  expect(
    settle(state, {
      pullComplete: true,
      sentNoWrites: true,
      writesDeferred: false,
    }),
  ).toBe(false);
  expect(recordHealRefused(state)).toBe(false);
});

// A heal whose baseline fills the request settles no queued update, and the
// bundle is healed all the same: the machine starts over.
test("a heal that commits only its baseline starts over", () => {
  const state = {};
  expect(recordHealRefused(state)).toBe(true);
  expect(settle(state, { pullComplete: true, writesDeferred: true })).toBe(
    true,
  );

  expect(
    settle(state, {
      acceptedRecoveryBaseline: true,
      pullComplete: true,
      sentNoWrites: true,
      writesDeferred: false,
    }),
  ).toBe(false);
  expect(recordHealRefused(state)).toBe(true);
});

// Rotation settlement sends no heal and no sync pass settles it, so a pull
// owed to a heal must not withhold the ordinary writes it commits.
test("a pass that cannot heal defers only for a park", () => {
  const state = {};
  expect(recordHealRefused(state)).toBe(true);
  expect(shouldDeferDocumentStoreQueuedWrites(state)).toBe(true);
  expect(shouldDeferDocumentStoreQueuedWrites(state, false)).toBe(false);

  expect(recordDocumentPeerRestoreParked(state)).toBe(true);
  expect(shouldDeferDocumentStoreQueuedWrites(state, false)).toBe(true);
});
