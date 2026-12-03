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
  pass: { readonly pullComplete: boolean; readonly writesDeferred: boolean },
): boolean {
  return settleDocumentStoreQueuedWriteDeferralAfterSync({
    outgoingUpdateCount: 1,
    pullPage: { throughUpdateCount: 1, throughUpdateId: null },
    settledPendingUpdateCount: pass.writesDeferred ? 0 : 1,
    state,
    ...pass,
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
