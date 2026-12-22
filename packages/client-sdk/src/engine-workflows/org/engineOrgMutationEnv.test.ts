import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import {
  type OrgMutationEnv,
  resolveTargetsForUsers,
} from "./engineOrgMutationEnv";

afterEach(() => {
  mock.restore();
});

const KEY = "AAAA";

interface ImportRequest {
  readonly organizationId?: string;
  readonly userId?: string;
}

/** The engine knows Alice and Bob. No signed policy says who Eve is. */
function setup() {
  const imports: ImportRequest[] = [];
  const reads: Array<string | undefined> = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      const request = input as ImportRequest;
      imports.push(request);
      if (request.userId === "user-eve") return { found: false };
      return {
        encapsulationKeyFingerprint: "enc-fp",
        encapsulationPublicKey: KEY,
        signingKeyFingerprint: `fp-${request.userId}`,
        signingPublicKey: KEY,
      };
    },
  );
  spyOn(remoteWorkflow, "runEngineRemoteAuthWorkflow").mockImplementation(
    async (_client, input) => {
      reads.push((input as ImportRequest).userId);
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
    client: {},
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
  return { env, imports, reads };
}

test("the engine is told whose signed policies have to name a member", async () => {
  const { env, imports } = setup();
  const targets = await resolveTargetsForUsers(env, ["user-alice", "user-bob"]);
  expect(targets.map((target) => target.userId)).toEqual([
    "user-alice",
    "user-bob",
  ]);
  expect(imports.map((request) => request.organizationId)).toEqual([
    "org-1",
    "org-1",
  ]);
});

test("somebody whom no signed policy names is not wrapped a key for", async () => {
  const { env, reads } = setup();
  const everyone = ["user-bob", "user-eve"];
  await expect(resolveTargetsForUsers(env, everyone)).rejects.toThrow(
    "User encryption target is unavailable for user-eve",
  );
  // A folder may be shared with them. Then the engine reads them itself.
  const known = await resolveTargetsForUsers(env, everyone, "known");
  expect(known.map((target) => target.userId)).toEqual(["user-bob"]);
  expect(reads).toEqual(["user-bob"]);
  expect(env.targetCache.has("user-eve")).toBe(false);
});
