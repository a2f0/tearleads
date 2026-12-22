import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import { resolveUncachedGrantUserTargets } from "./engineOrgContainerRemat";
import {
  type OrgMutationEnv,
  resolveTargetsForUsers,
} from "./engineOrgMutationEnv";

afterEach(() => {
  mock.restore();
});

const KEY = "AAAA";

interface UserRequest {
  readonly userId?: string;
}

/** Signed policies say who Alice and Bob are, and none says who Eve is. */
function setup() {
  const reads: Array<string | undefined> = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      const { userId } = input as UserRequest;
      if (userId === "user-eve") return { found: false };
      return {
        encapsulationKeyFingerprint: "enc-fp",
        encapsulationPublicKey: KEY,
        signingKeyFingerprint: `fp-${userId}`,
        signingPublicKey: KEY,
      };
    },
  );
  spyOn(remoteWorkflow, "runEngineRemoteAuthWorkflow").mockImplementation(
    async (_client, input) => {
      reads.push((input as UserRequest).userId);
      return {
        devices: [],
        headKeyEpoch: 1,
        headStateHash: "a".repeat(64),
        headUserEncryptionKeyFingerprint: "b".repeat(64),
        headUserEncryptionPublicKey: KEY,
        present: true,
      };
    },
  );
  const env = {
    apiBaseUrl: "https://api.example.test",
    client: {
      dispatch: async () => ({
        kind: "orgReadModel",
        readModel: {
          grants: [{ subjectId: "user-eve", subjectType: "user" }],
        },
      }),
    },
    readModel: {
      directoryUsers: [
        { signingKeyFingerprint: "fp-user-bob", userId: "user-bob" },
        { signingKeyFingerprint: "fp-invented", userId: "user-eve" },
      ],
    },
    rootSigningFingerprint: "fp-user-alice",
    targetCache: new Map(),
    userId: "user-alice",
  } as unknown as OrgMutationEnv;
  return { env, reads };
}

test("somebody whom no signed policy names is not wrapped a key for", async () => {
  const { env, reads } = setup();
  const everyone = ["user-bob", "user-eve"];
  await expect(resolveTargetsForUsers(env, everyone)).rejects.toThrow(
    "User encryption target is unavailable for user-eve",
  );
  // A folder may be shared with them. Then the engine reads them itself.
  const known = await resolveTargetsForUsers(env, everyone, "known");
  expect(known.map((target) => target.userId)).toEqual(["user-bob"]);
  await resolveUncachedGrantUserTargets(env);
  expect(reads).toEqual(["user-bob"]);
  expect(env.targetCache.has("user-eve")).toBe(false);
});
