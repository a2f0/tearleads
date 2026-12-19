import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import type { PrincipalContainerGrant } from "@tearleads/crypto";
import type {
  PrincipalProjectionMemberRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import {
  buildEngineAddGroupMemberPolicy,
  buildEngineInitialGroupPolicy,
  buildEngineOrgDirectorySuccessor,
  buildEngineRotatedGroupPolicy,
  policyHeadFromRequest,
  removeDescriptorGroupHead,
  replaceDescriptorGroupHead,
} from "./engineOrgPolicyBuilders";
import { parseEngineOrgAuthorityDescriptor } from "./enginePolicyResolution";
import { buildEngineSetGroupGrantPolicy } from "./enginePrincipalPolicySigning";
import {
  ADMINS,
  ALICE,
  BOB,
  bundleOf,
  CAROL,
  CONTAINER,
  type Directory,
  entropy,
  fill,
  firstDirectory,
  groupHead,
  MEMBERS,
  makeUser,
  ORG,
  OTHER_CONTAINER,
  SIGNED_AT,
  sha256,
  TEAM,
  type User,
} from "./groupCommitVectors.testFixtures";

/**
 * Whole group commits authored by these builders from fixed entropy and a fixed
 * date, for `admin_group_commit_vector_tests.rs` to author again in Rust.
 * Record them with `GROUP_COMMIT_VECTORS=record`.
 */
const VECTORS = new URL(
  "../../../../core/crates/tearleads-engine/src/admin/vectors/group_commits.jsonl",
  import.meta.url,
);
const { GROUP_COMMIT_VECTORS, TEARLEADS_TEST_FAST_SIGNATURES } = process.env;
const HEADER = `# Group commits authored by the TypeScript policy builders, which
# admin_group_commit_vector_tests.rs authors again. Long strings are stored as
# their SHA-256. Written by groupCommitVectors.test.ts with
# GROUP_COMMIT_VECTORS=record; do not edit.
`;

interface Commit {
  readonly groupPolicy?: PutPrincipalPolicyRequest;
  readonly initialGroupPolicy?: PutPrincipalPolicyRequest;
  readonly memberPolicy?: PutPrincipalPolicyRequest;
  readonly organizationPolicy: PutPrincipalPolicyRequest;
}

interface Author {
  readonly directory: Directory;
  readonly targets: ReadonlyMap<string, User>;
  readonly unwrap: boolean;
  readonly user: User;
}

const targetsOf = (
  author: Author,
  projection: ReadonlyArray<{ readonly userId: string }>,
) =>
  projection.map(({ userId }) => {
    const user = author.targets.get(userId);
    if (!user) throw new Error(`no target for ${userId}`);
    return user.target;
  });

const unwrapKeys = (author: Author) =>
  author.unwrap ? [author.user.secretKey] : [];

async function orgSuccessor(
  author: Author,
  next: {
    readonly adminProjection?: ReadonlyArray<PrincipalProjectionMemberRequest>;
    readonly heads?: ReadonlyArray<PutPrincipalPolicyRequest>;
    readonly removed?: string;
  },
): Promise<PutPrincipalPolicyRequest> {
  const { admins, org } = author.directory;
  let descriptor = parseEngineOrgAuthorityDescriptor(
    org.currentPayload.ciphertext,
  );
  for (const request of next.heads ?? []) {
    descriptor = replaceDescriptorGroupHead(
      descriptor,
      await policyHeadFromRequest(request),
    );
  }
  if (next.removed) {
    descriptor = removeDescriptorGroupHead(descriptor, next.removed);
  }
  const adminProjection = next.adminProjection ?? admins.currentProjection;
  return buildEngineOrgDirectorySuccessor({
    adminProjection,
    adminTargets: targetsOf(author, adminProjection),
    currentOrg: org,
    nextDescriptor: descriptor,
    signer: author.user.signer,
    unwrapSecretKeys: unwrapKeys(author),
  });
}

const currentGroup = (directory: Directory, groupId: string) => {
  const bundle =
    groupId === ADMINS
      ? directory.admins
      : groupId === MEMBERS
        ? directory.members
        : directory.team;
  if (!bundle) throw new Error("the group does not exist yet");
  return bundle;
};

const authorityFor = (author: Author, groupId: string) =>
  groupId === ADMINS ? null : groupHead(author.directory.admins);

async function createGroup(author: Author): Promise<Commit> {
  const initialGroupPolicy = await buildEngineInitialGroupPolicy({
    externalAuthority: groupHead(author.directory.admins),
    groupId: TEAM,
    metadataKey: {
      containerId: CONTAINER,
      containerKeyEpochId: `container:${CONTAINER}:1`,
      keyMaterial: new Uint8Array(sha256("metadata-key")),
      organizationId: ORG,
    },
    name: "  Family Care  ",
    signer: author.user.signer,
  });
  return {
    initialGroupPolicy,
    organizationPolicy: await orgSuccessor(author, {
      heads: [initialGroupPolicy],
    }),
  };
}

async function addUser(
  author: Author,
  groupId: string,
  target: User,
): Promise<Commit> {
  const { members } = author.directory;
  const add = (current: PrincipalPolicyBundleResponse, id: string) =>
    buildEngineAddGroupMemberPolicy({
      current,
      currentTargets: targetsOf(author, current.currentProjection),
      externalAuthority: authorityFor(author, id),
      isAdminsGroup: id === ADMINS,
      signer: author.user.signer,
      target: target.target,
      unwrapSecretKeys: unwrapKeys(author),
    });
  const enrolls =
    groupId !== MEMBERS &&
    !members.currentProjection.some((m) => m.userId === target.target.userId);
  const memberPolicy = enrolls
    ? (await add(members, MEMBERS)).request
    : undefined;
  const groupPolicy = (
    await add(currentGroup(author.directory, groupId), groupId)
  ).request;
  return {
    groupPolicy,
    ...(memberPolicy ? { memberPolicy } : {}),
    organizationPolicy: await orgSuccessor(author, {
      ...(groupId === ADMINS
        ? { adminProjection: groupPolicy.projection }
        : {}),
      heads: [groupPolicy, ...(memberPolicy ? [memberPolicy] : [])],
    }),
  };
}

async function rotateGroup(
  author: Author,
  groupId: string,
  next: {
    readonly grants?: ReadonlyArray<PrincipalContainerGrant>;
    readonly projection?: ReadonlyArray<PrincipalProjectionMemberRequest>;
  },
): Promise<Commit> {
  const current = currentGroup(author.directory, groupId);
  const nextProjection = next.projection ?? current.currentProjection;
  const groupPolicy = await buildEngineRotatedGroupPolicy({
    current,
    externalAuthority: authorityFor(author, groupId),
    nextGrants: next.grants ?? current.currentGrants,
    nextProjection,
    nextTargets: targetsOf(author, nextProjection),
    signer: author.user.signer,
  });
  return {
    groupPolicy,
    organizationPolicy: await orgSuccessor(author, {
      ...(groupId === ADMINS
        ? { adminProjection: groupPolicy.projection }
        : {}),
      heads: [groupPolicy],
    }),
  };
}

const removeUser = (author: Author, groupId: string, userId: string) =>
  rotateGroup(author, groupId, {
    projection: currentGroup(
      author.directory,
      groupId,
    ).currentProjection.filter((m) => m.userId !== userId),
  });

const revokeGrant = (author: Author, groupId: string, containerId: string) =>
  rotateGroup(author, groupId, {
    grants: currentGroup(author.directory, groupId).currentGrants.filter(
      (g) => g.containerId !== containerId,
    ),
  });

async function setGrant(
  author: Author,
  groupId: string,
  grant: PrincipalContainerGrant,
): Promise<Commit> {
  const current = currentGroup(author.directory, groupId);
  const groupPolicy = await buildEngineSetGroupGrantPolicy({
    current,
    externalAuthority: authorityFor(author, groupId),
    nextGrants: [
      ...current.currentGrants.filter(
        (g) => g.containerId !== grant.containerId,
      ),
      grant,
    ],
    signer: author.user.signer,
  });
  return {
    groupPolicy,
    organizationPolicy: await orgSuccessor(author, { heads: [groupPolicy] }),
  };
}

async function apply(directory: Directory, commit: Commit): Promise<Directory> {
  const group = commit.groupPolicy ?? commit.initialGroupPolicy;
  const groupBundle = group ? await bundleOf(group) : null;
  const id = groupBundle?.currentState.principalId;
  const next = {
    ...directory,
    ...(commit.memberPolicy
      ? { members: await bundleOf(commit.memberPolicy) }
      : {}),
    org: await bundleOf(commit.organizationPolicy),
  };
  if (!groupBundle) return { ...next, team: null };
  if (id === ADMINS) return { ...next, admins: groupBundle };
  if (id === MEMBERS) return { ...next, members: groupBundle };
  return { ...next, team: groupBundle };
}

/** Long strings as their digest: the fixture stays small and still exact. */
function digestLongStrings(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > 100
      ? `sha256:${sha256(value).toString("hex")}`
      : value;
  }
  if (Array.isArray(value)) return value.map(digestLongStrings);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, item]) => [key, digestLongStrings(item)]),
    );
  }
  return value;
}

async function authorEveryCommit(): Promise<string> {
  const alice = await makeUser(ALICE);
  const bob = await makeUser(BOB);
  const carol = await makeUser(CAROL);
  const aliceRotated = await makeUser(ALICE, 2);
  const targets = new Map([
    [ALICE, alice],
    [BOB, bob],
    [CAROL, carol],
  ]);
  const rotatedTargets = new Map([...targets, [ALICE, aliceRotated]]);
  const lines: string[] = [];
  const record = async (
    name: string,
    directory: Directory,
    commit: (author: Author) => Promise<Commit>,
    overrides: Partial<Author> = {},
  ): Promise<Directory> => {
    entropy(`commit/${name}`);
    const authored = await commit({
      directory,
      targets,
      unwrap: true,
      user: alice,
      ...overrides,
    });
    lines.push(JSON.stringify({ commit: digestLongStrings(authored), name }));
    return apply(directory, authored);
  };

  const first = await firstDirectory(alice);
  const created = await record("create-group", first, createGroup);
  const withBob = await record("add-user-enrolls-member", created, (a) =>
    addUser(a, TEAM, bob),
  );
  await record("add-user-already-member", withBob, (a) =>
    addUser(a, ADMINS, bob),
  );
  await record("add-user-to-members", withBob, (a) =>
    addUser(a, MEMBERS, carol),
  );
  const twoAdmins = await record("add-admin-keeps-key", created, (a) =>
    addUser(a, ADMINS, bob),
  );
  await record(
    "add-admin-without-key-rotates",
    created,
    (a) => addUser(a, ADMINS, bob),
    { unwrap: false },
  );
  await record(
    "add-admin-stale-epoch-rotates",
    created,
    (a) => addUser(a, ADMINS, bob),
    { targets: rotatedTargets },
  );
  await record("remove-user", withBob, (a) => removeUser(a, TEAM, BOB));
  await record("remove-admin", twoAdmins, (a) => removeUser(a, ADMINS, BOB));
  await record(
    "admin-acts-after-growth",
    twoAdmins,
    (a) => addUser(a, TEAM, carol),
    { user: bob },
  );
  const granted = await record("set-grant", withBob, (a) =>
    setGrant(a, TEAM, { accessLevel: "write", containerId: CONTAINER }),
  );
  const grantedTwice = await record("set-second-grant", granted, (a) =>
    setGrant(a, TEAM, { accessLevel: "read", containerId: OTHER_CONTAINER }),
  );
  await record("change-grant", grantedTwice, (a) =>
    setGrant(a, TEAM, { accessLevel: "admin", containerId: OTHER_CONTAINER }),
  );
  await record("set-admins-grant", first, (a) =>
    setGrant(a, ADMINS, { accessLevel: "admin", containerId: CONTAINER }),
  );
  await record("revoke-grant", grantedTwice, (a) =>
    revokeGrant(a, TEAM, CONTAINER),
  );
  await record("delete-group", grantedTwice, async (a) => ({
    organizationPolicy: await orgSuccessor(a, { removed: TEAM }),
  }));
  return `${HEADER}${lines.join("\n")}\n`;
}

afterEach(() => {
  setSystemTime();
});

test("the group commits the Rust engine is held to", async () => {
  // The stand-in signatures of a fast local run are not what the engine signs.
  if (TEARLEADS_TEST_FAST_SIGNATURES === "1") return;
  setSystemTime(new Date(SIGNED_AT));
  const random = spyOn(crypto, "getRandomValues").mockImplementation(((
    out: Uint8Array,
  ) => {
    fill(out);
    return out;
  }) as typeof crypto.getRandomValues);
  let authored: string;
  try {
    authored = await authorEveryCommit();
  } finally {
    random.mockRestore();
  }
  if (GROUP_COMMIT_VECTORS === "record") {
    writeFileSync(VECTORS, authored);
  }
  expect(authored).toBe(readFileSync(VECTORS, "utf8"));
});
