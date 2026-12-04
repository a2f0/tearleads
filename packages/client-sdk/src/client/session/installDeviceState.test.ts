import { expect, test } from "bun:test";
import {
  type DeviceEncryptionKeyScope,
  EMPTY_ENCRYPTION_SCOPE,
  initialUserEncryptionKeysState,
  transitionUserEncryptionKeys,
} from "./installDeviceState";

const SCOPE_A: DeviceEncryptionKeyScope = {
  databaseId: "db-1",
  rootFingerprint: "fp-a",
  userId: "user-a",
};

const SCOPE_B: DeviceEncryptionKeyScope = {
  databaseId: "db-1",
  rootFingerprint: "fp-b",
  userId: "user-b",
};

test("transitions cleanly across set_scope, adopt_enrolled, and mark_removed", () => {
  const key1 = new Uint8Array([1, 2, 3]);
  let state = initialUserEncryptionKeysState();
  expect(state).toEqual({
    status: "unhydrated",
    scope: EMPTY_ENCRYPTION_SCOPE,
  });

  state = transitionUserEncryptionKeys(state, {
    type: "set_scope",
    scope: SCOPE_A,
  });
  expect(state).toEqual({ status: "unhydrated", scope: SCOPE_A });

  state = transitionUserEncryptionKeys(state, {
    type: "adopt_enrolled",
    scope: SCOPE_A,
    keys: [key1],
  });
  expect(state).toEqual({
    status: "enrolled",
    scope: SCOPE_A,
    keys: [key1],
  });
  // Re-adopting identical keys for the same scope is a referential no-op.
  expect(
    transitionUserEncryptionKeys(state, {
      type: "adopt_enrolled",
      scope: SCOPE_A,
      keys: [new Uint8Array([1, 2, 3])],
    }),
  ).toBe(state);

  state = transitionUserEncryptionKeys(state, {
    type: "mark_removed",
    scope: SCOPE_A,
  });
  expect(state).toEqual({ status: "removed", scope: SCOPE_A });
});

test("ignores stale async adopt_enrolled and mark_removed events after scope switches", () => {
  const keyA = new Uint8Array([10]);
  const keyB = new Uint8Array([20]);
  let state = transitionUserEncryptionKeys(initialUserEncryptionKeysState(), {
    type: "set_scope",
    scope: SCOPE_B,
  });
  state = transitionUserEncryptionKeys(state, {
    type: "adopt_enrolled",
    scope: SCOPE_B,
    keys: [keyB],
  });

  // Late removal or enrollment callback for previous user A must not disturb B.
  expect(
    transitionUserEncryptionKeys(state, {
      type: "mark_removed",
      scope: SCOPE_A,
    }),
  ).toBe(state);
  expect(
    transitionUserEncryptionKeys(state, {
      type: "adopt_enrolled",
      scope: SCOPE_A,
      keys: [keyA],
    }),
  ).toBe(state);

  // Switching to an incomplete scope clears keys and resets to unhydrated.
  const cleared = transitionUserEncryptionKeys(state, {
    type: "set_scope",
    scope: EMPTY_ENCRYPTION_SCOPE,
  });
  expect(cleared).toEqual({
    status: "unhydrated",
    scope: EMPTY_ENCRYPTION_SCOPE,
  });
  expect(
    transitionUserEncryptionKeys(cleared, {
      type: "mark_removed",
      scope: SCOPE_A,
    }),
  ).toBe(cleared);
});

test("mark_unenrolled never demotes an already enrolled or removed scope", () => {
  const keyA = new Uint8Array([10]);
  const enrolled = transitionUserEncryptionKeys(
    initialUserEncryptionKeysState(),
    {
      keys: [keyA],
      scope: SCOPE_A,
      type: "adopt_enrolled",
    },
  );
  expect(
    transitionUserEncryptionKeys(enrolled, {
      scope: SCOPE_A,
      type: "mark_unenrolled",
    }),
  ).toBe(enrolled);

  const removed = transitionUserEncryptionKeys(enrolled, {
    scope: SCOPE_A,
    type: "mark_removed",
  });
  expect(
    transitionUserEncryptionKeys(removed, {
      scope: SCOPE_A,
      type: "mark_unenrolled",
    }),
  ).toBe(removed);
});

test("removed is terminal and adopt_enrolled never downgrades to fewer epochs", () => {
  const key1 = new Uint8Array([1]);
  const key2 = new Uint8Array([2]);
  const epoch1 = transitionUserEncryptionKeys(
    initialUserEncryptionKeysState(),
    {
      keys: [key1],
      scope: SCOPE_A,
      type: "adopt_enrolled",
    },
  );
  const epoch2 = transitionUserEncryptionKeys(epoch1, {
    keys: [key2, key1],
    scope: SCOPE_A,
    type: "adopt_enrolled",
  });
  expect(epoch2).toEqual({
    status: "enrolled",
    scope: SCOPE_A,
    keys: [key2, key1],
  });
  // A stale hydration carrying only epoch 1 must not overwrite epoch 2.
  expect(
    transitionUserEncryptionKeys(epoch2, {
      keys: [key1],
      scope: SCOPE_A,
      type: "adopt_enrolled",
    }),
  ).toBe(epoch2);
  // Once removed, a late adopt_enrolled for the same scope cannot un-remove it.
  const removed = transitionUserEncryptionKeys(epoch2, {
    scope: SCOPE_A,
    type: "mark_removed",
  });
  expect(
    transitionUserEncryptionKeys(removed, {
      keys: [key2, key1],
      scope: SCOPE_A,
      type: "adopt_enrolled",
    }),
  ).toBe(removed);
});

test("dispose ignores late key events and empty scopes until a complete scope reactivates it", () => {
  const key1 = new Uint8Array([1]);
  const enrolled = transitionUserEncryptionKeys(
    initialUserEncryptionKeysState(),
    {
      keys: [key1],
      scope: SCOPE_A,
      type: "adopt_enrolled",
    },
  );
  const disposed = transitionUserEncryptionKeys(enrolled, { type: "dispose" });
  expect(disposed).toEqual({ status: "disposed" });
  expect(
    transitionUserEncryptionKeys(disposed, {
      keys: [key1],
      scope: SCOPE_A,
      type: "adopt_enrolled",
    }),
  ).toBe(disposed);
  expect(
    transitionUserEncryptionKeys(disposed, {
      scope: EMPTY_ENCRYPTION_SCOPE,
      type: "set_scope",
    }),
  ).toBe(disposed);
  expect(
    transitionUserEncryptionKeys(disposed, {
      scope: SCOPE_A,
      type: "mark_unenrolled",
    }),
  ).toBe(disposed);
  expect(
    transitionUserEncryptionKeys(disposed, {
      scope: SCOPE_A,
      type: "mark_removed",
    }),
  ).toBe(disposed);
  // Identity transitions reuse the same SDK instance after dispose() once a
  // new complete scope activates.
  expect(
    transitionUserEncryptionKeys(disposed, {
      scope: SCOPE_B,
      type: "set_scope",
    }),
  ).toEqual({ status: "unhydrated", scope: SCOPE_B });
});
