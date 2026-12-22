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
  readonly organizationId?: string;
  readonly userId?: string;
}

/** The policies of `org-1` say who Alice and Bob are, and none says who Eve is. */
function setup() {
  const reads: Array<string | undefined> = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      const { organizationId, userId } = input as UserRequest;
      const isNamed = organizationId === "org-1" && userId !== "user-eve";
      if (!isNamed) return { found: false };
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
    organizationId: "org-1",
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
