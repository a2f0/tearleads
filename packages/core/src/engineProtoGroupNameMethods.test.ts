import { describe, expect, test } from "bun:test";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import {
  createAsyncGroupNameMethods,
  createGroupNameMethods,
} from "./engineProtoGroupNameMethods";
import type { EngineOpenGroupNameInput } from "./engineWorkflowTypes";

const GROUP = {
  groupId: "group-1",
  organizationId: "org-1",
  stateHash: "a".repeat(64),
};
const CUSTOM: EngineOpenGroupNameInput = {
  ...GROUP,
  callerKeys: {
    groupSecretKeysByEpochId: { "epoch-1": btoa("group-secret") },
    userSecretKeysByFingerprint: { "fp-1": btoa("user-secret") },
  },
  projection: { containerKeks: [] },
};

type OpenGroupNameRequest = NonNullable<
  Parameters<EngineProtoClients["sync"]["openGroupName"]>[0]
>;

/** Answers with "Family", recording the request and the keys while they last. */
function fakeEngine(failure?: Error) {
  const requests: OpenGroupNameRequest[] = [];
  const keysWhenSent: string[] = [];
  const keysIn = (request: OpenGroupNameRequest) => [
    ...Object.values(request.callerKeys?.groupSecretKeysByEpochId ?? {}),
    ...Object.values(request.callerKeys?.userSecretKeysByFingerprint ?? {}),
  ];
  const openGroupName = (request: OpenGroupNameRequest) => {
    requests.push(request);
    for (const key of keysIn(request)) {
      keysWhenSent.push(new TextDecoder().decode(key));
    }
    if (failure) throw failure;
    return { name: "Family" };
  };
  return {
    expectKeysWiped() {
      const keys = requests.flatMap(keysIn);
      expect(keys).toHaveLength(keysWhenSent.length);
      for (const key of keys) {
        expect(key.every((byte) => byte === 0)).toBe(true);
      }
    },
    keysWhenSent,
    methods: {
      async: createAsyncGroupNameMethods({
        sync: {
          openGroupName: async (request: OpenGroupNameRequest) =>
            openGroupName(request),
        },
      } as unknown as Pick<AsyncEngineProtoClients, "sync">),
      sync: createGroupNameMethods({
        sync: { openGroupName },
      } as unknown as Pick<EngineProtoClients, "sync">),
    },
    requests,
  };
}

describe("openGroupName", () => {
  for (const kind of ["sync", "async"] as const) {
    test(`${kind}: sends the container and keys, then wipes the keys`, async () => {
      const engine = fakeEngine();
      expect(await engine.methods[kind].openGroupName(CUSTOM)).toEqual({
        name: "Family",
      });
      expect(engine.requests).toMatchObject([
        { ...GROUP, projectionJson: '{"containerKeks":[]}' },
      ]);
      expect(engine.keysWhenSent).toEqual(["group-secret", "user-secret"]);
      engine.expectKeysWiped();
    });

    test(`${kind}: wipes the keys when the engine refuses`, async () => {
      const engine = fakeEngine(new Error("refused"));
      const open = async () => engine.methods[kind].openGroupName(CUSTOM);
      await expect(open()).rejects.toThrow("refused");
      expect(engine.keysWhenSent).toHaveLength(2);
      engine.expectKeysWiped();
    });

    test(`${kind}: sends neither for a built-in group`, async () => {
      const engine = fakeEngine();
      await engine.methods[kind].openGroupName(GROUP);
      expect(engine.requests).toEqual([GROUP]);
    });
  }
});
