import { expect, test } from "bun:test";
import {
  type KeyingVerificationCode,
  KeyingVerificationError,
} from "../core/verificationError";
import type { PrincipalPolicyAuthorization } from "../principalPolicy/principalPolicyTypes";
import { createContainerManifestFixture } from "./containerAccess.testFixtures";
import type {
  ContainerDirectGrant,
  ContainerGrantPrincipalHead,
  VerifiedContainerAccessManifest,
} from "./containerAccessTypes";
import {
  groupHead,
  hash,
  policyOf,
} from "./containerAccessVectors.testFixtures";
import { assertContainerPathIntegrity } from "./containerParentAuthority";
import {
  requireContainerPathUserAccess,
  resolveContainerPathUserAccessLevel,
  resolveContainerStatePathUserAccessLevel,
  resolveHistoricalContainerPathUserAccessLevel,
} from "./containerPathAccess";

function expectThrowsVerification(
  run: () => unknown,
  code: KeyingVerificationCode,
  message: string,
): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(KeyingVerificationError);
  if (!(caught instanceof KeyingVerificationError)) {
    throw new Error("Expected KeyingVerificationError");
  }
  expect(caught.code).toBe(code);
  expect(caught.message).toBe(message);
}

function expectAllResolversRefuse(
  path: readonly VerifiedContainerAccessManifest[],
  code: KeyingVerificationCode,
  suffix: string,
): void {
  expectThrowsVerification(
    () => assertContainerPathIntegrity(path, "custom"),
    code,
    `custom ${suffix}`,
  );
  expectThrowsVerification(
    () => resolveContainerPathUserAccessLevel({ path, userId: "alice" }),
    code,
    `container authorization ${suffix}`,
  );
  expectThrowsVerification(
    () =>
      resolveHistoricalContainerPathUserAccessLevel({ path, userId: "alice" }),
    code,
    `historical container authorization ${suffix}`,
  );
  expectThrowsVerification(
    () =>
      requireContainerPathUserAccess({
        label: "container move",
        minimumAccessLevel: "read",
        path,
        principalPolicies: [],
        userId: "alice",
      }),
    code,
    `container move ${suffix}`,
  );
}

async function makeNode(input: {
  readonly containerId: string;
  readonly organizationId?: string;
  readonly parentContainerId?: string | null;
  readonly parentManifestHash?: string | null;
  readonly directGrants?: readonly ContainerDirectGrant[];
  readonly epoch?: number;
  readonly previousManifestHash?: string | null;
  readonly referencedPrincipalHeads?: VerifiedContainerAccessManifest["state"]["referencedPrincipalHeads"];
}): Promise<VerifiedContainerAccessManifest> {
  return createContainerManifestFixture({
    containerId: input.containerId,
    directGrants: input.directGrants ?? [
      { subjectType: "user", subjectId: "alice", accessLevel: "admin" },
    ],
    ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
    organizationId: input.organizationId ?? "organization-1",
    parentContainerId: input.parentContainerId ?? null,
    parentManifestHash: input.parentManifestHash ?? null,
    previousManifestHash: input.previousManifestHash ?? null,
    referencedPrincipalHeads: input.referencedPrincipalHeads ?? [],
  });
}

async function buildFourNodePath() {
  const root = await makeNode({
    containerId: "container-root",
    directGrants: [
      { subjectType: "user", subjectId: "alice", accessLevel: "read" },
    ],
  });
  const child = await makeNode({
    containerId: "container-child",
    parentContainerId: root.state.containerId,
    parentManifestHash: root.manifestHash,
    directGrants: [
      { subjectType: "user", subjectId: "alice", accessLevel: "write" },
      { subjectType: "user", subjectId: "bob", accessLevel: "read" },
    ],
  });
  const grandchild = await makeNode({
    containerId: "container-grandchild",
    parentContainerId: child.state.containerId,
    parentManifestHash: child.manifestHash,
    directGrants: [
      { subjectType: "user", subjectId: "alice", accessLevel: "admin" },
    ],
  });
  const leaf = await makeNode({
    containerId: "container-leaf",
    parentContainerId: grandchild.state.containerId,
    parentManifestHash: grandchild.manifestHash,
    directGrants: [],
  });
  return { root, child, grandchild, leaf };
}

test("empty path returns null for resolvers and throws missing_dependency for require", () => {
  expect(() => assertContainerPathIntegrity([], "custom")).not.toThrow();
  expect(
    resolveContainerPathUserAccessLevel({ path: [], userId: "alice" }),
  ).toBeNull();
  expect(
    resolveHistoricalContainerPathUserAccessLevel({
      path: [],
      userId: "alice",
    }),
  ).toBeNull();

  for (const path of [[], undefined] as const) {
    expectThrowsVerification(
      () =>
        requireContainerPathUserAccess({
          label: "container move",
          minimumAccessLevel: "read",
          path,
          principalPolicies: [],
          userId: "alice",
        }),
      "missing_dependency",
      "container move path is required",
    );
  }
});

test("non-root start fails closed before organization and contiguity checks", async () => {
  const { root, child, grandchild } = await buildFourNodePath();
  // Synthetic half-null root states exercise both halves of the defensive OR guard
  // (deriveContainerAccessManifest already refuses half-null parent fields).
  const rootWithParentHashOnly: VerifiedContainerAccessManifest = {
    ...root,
    state: { ...root.state, parentManifestHash: hash("aa") },
  };
  const rootWithParentIdOnly: VerifiedContainerAccessManifest = {
    ...root,
    state: { ...root.state, parentContainerId: "container-missing" },
  };
  const foreignLeaf = await makeNode({
    containerId: "container-foreign",
    organizationId: "organization-2",
    parentContainerId: "container-unrelated",
    parentManifestHash: hash("bb"),
  });

  // Non-root start takes precedence over subsequent cross-org or gap errors.
  for (const malformed of [
    [child],
    [child, grandchild],
    [child, foreignLeaf],
    [rootWithParentHashOnly],
    [rootWithParentIdOnly],
  ]) {
    expectAllResolversRefuse(
      malformed,
      "missing_dependency",
      "path must start at a root",
    );
  }
});

test("cross-organization entry throws object_mismatch and precedes duplicate/gap checks on the same entry", async () => {
  const { root, child, grandchild } = await buildFourNodePath();
  const foreignContiguousChild = await makeNode({
    containerId: "container-foreign-child",
    organizationId: "organization-2",
    parentContainerId: root.state.containerId,
    parentManifestHash: root.manifestHash,
  });
  const foreignNonContiguousChild = await makeNode({
    containerId: "container-foreign-gap",
    organizationId: "organization-2",
    parentContainerId: "container-unrelated",
    parentManifestHash: hash("cc"),
  });
  const foreignDuplicateId = await makeNode({
    containerId: root.state.containerId,
    organizationId: "organization-2",
    parentContainerId: root.state.containerId,
    parentManifestHash: root.manifestHash,
  });

  for (const malformed of [
    [root, foreignContiguousChild],
    [root, foreignNonContiguousChild],
    [root, foreignDuplicateId],
    [root, child, foreignContiguousChild],
  ]) {
    expectAllResolversRefuse(
      malformed,
      "object_mismatch",
      "path crosses organizations",
    );
  }

  // Per-entry walk order: an earlier gap in org 1 fails before a later org-2 entry.
  expectAllResolversRefuse(
    [root, grandchild, foreignContiguousChild],
    "missing_dependency",
    "path is not contiguous",
  );
});

test("duplicate root, duplicate child, ancestor cycle, skipped intermediate, and swapped interior throw missing_dependency", async () => {
  const { root, child, grandchild, leaf } = await buildFourNodePath();
  const selfParentedChild = await makeNode({
    containerId: child.state.containerId,
    parentContainerId: child.state.containerId,
    parentManifestHash: child.manifestHash,
  });
  // Every parentContainerId matches the previous node; only `seen.has` catches the cycle.
  const cycleBackToRoot = await makeNode({
    containerId: root.state.containerId,
    parentContainerId: grandchild.state.containerId,
    parentManifestHash: grandchild.manifestHash,
  });

  for (const malformed of [
    [root, root],
    [root, child, child],
    [root, child, selfParentedChild],
    [root, child, grandchild, cycleBackToRoot],
    [root, grandchild],
    [root, child, leaf],
    [root, grandchild, child, leaf],
  ]) {
    expectAllResolversRefuse(
      malformed,
      "missing_dependency",
      "path is not contiguous",
    );
  }

  // Contrast: the state-only fold skips topology checks over already-trusted states.
  expect(
    resolveContainerStatePathUserAccessLevel({
      states: [child.state, root.state],
      principalPolicies: [],
      userId: "alice",
    }),
  ).toBe("write");
});

test("authorization levels distinguish current and referenced membership and enforce minimumAccessLevel", async () => {
  const v1 = groupHead("group-1", {
    version: 1,
    stateHash: hash("a0"),
  }) as ContainerGrantPrincipalHead;
  const v2 = groupHead("group-1", { version: 2, stateHash: hash("a1") });
  const policy = policyOf(
    v2,
    ["carol"],
    [{ state: v1, projection: [{ userId: "bob" }], grants: [] }],
  ) as unknown as PrincipalPolicyAuthorization;

  const root = await makeNode({
    containerId: "container-group-root",
    directGrants: [
      { subjectType: "user", subjectId: "alice", accessLevel: "read" },
      { subjectType: "group", subjectId: "group-1", accessLevel: "write" },
    ],
    referencedPrincipalHeads: [v1],
  });
  const child = await makeNode({
    containerId: "container-group-child",
    parentContainerId: root.state.containerId,
    parentManifestHash: root.manifestHash,
    directGrants: [
      { subjectType: "user", subjectId: "alice", accessLevel: "admin" },
    ],
  });
  const path = [root, child];

  expect(
    resolveContainerPathUserAccessLevel({
      path,
      principalPolicies: [policy],
      userId: "alice",
    }),
  ).toBe("admin");
  // Bob was in v1 (referenced) but removed in v2 (current); Carol joined in v2.
  expect(
    resolveContainerPathUserAccessLevel({
      path,
      principalPolicies: [policy],
      userId: "bob",
    }),
  ).toBeNull();
  expect(
    resolveHistoricalContainerPathUserAccessLevel({
      path,
      principalPolicies: [policy],
      userId: "bob",
    }),
  ).toBe("write");
  expect(
    resolveContainerPathUserAccessLevel({
      path,
      principalPolicies: [policy],
      userId: "carol",
    }),
  ).toBe("write");
  expect(
    resolveHistoricalContainerPathUserAccessLevel({
      path,
      principalPolicies: [policy],
      userId: "carol",
    }),
  ).toBeNull();

  expect(() =>
    requireContainerPathUserAccess({
      label: "document link",
      minimumAccessLevel: "write",
      membershipAt: "referenced",
      path,
      principalPolicies: [policy],
      userId: "bob",
    }),
  ).not.toThrow();

  expectThrowsVerification(
    () =>
      requireContainerPathUserAccess({
        label: "document link",
        minimumAccessLevel: "write",
        path,
        principalPolicies: [policy],
        userId: "bob",
      }),
    "unauthorized",
    "document link signer lacks write access",
  );
  expectThrowsVerification(
    () =>
      requireContainerPathUserAccess({
        label: "document link",
        minimumAccessLevel: "admin",
        membershipAt: "referenced",
        path,
        principalPolicies: [policy],
        userId: "bob",
      }),
    "unauthorized",
    "document link signer lacks admin access",
  );
  expectThrowsVerification(
    () =>
      requireContainerPathUserAccess({
        label: "document link",
        minimumAccessLevel: "read",
        membershipAt: "referenced",
        path,
        principalPolicies: [policy],
        userId: "carol",
      }),
    "unauthorized",
    "document link signer lacks read access",
  );
});

test("F1 historical ancestor advancement remains accepted when descendants cite an older parentManifestHash", async () => {
  const { root, child, grandchild } = await buildFourNodePath();
  const advancedRoot = await makeNode({
    containerId: root.state.containerId,
    epoch: root.state.epoch + 1,
    previousManifestHash: root.manifestHash,
    directGrants: [
      { subjectType: "user", subjectId: "alice", accessLevel: "read" },
      { subjectType: "user", subjectId: "dave", accessLevel: "write" },
    ],
  });

  expect(advancedRoot.manifestHash).not.toBe(root.manifestHash);
  expect(child.state.parentManifestHash).toBe(root.manifestHash);

  const advancedPath = [advancedRoot, child, grandchild];
  expect(() =>
    assertContainerPathIntegrity(advancedPath, "historical advancement"),
  ).not.toThrow();
  expect(
    resolveContainerPathUserAccessLevel({
      path: advancedPath,
      userId: "dave",
    }),
  ).toBe("write");
  expect(
    resolveHistoricalContainerPathUserAccessLevel({
      path: advancedPath,
      userId: "alice",
    }),
  ).toBe("admin");
  expect(() =>
    requireContainerPathUserAccess({
      label: "container write",
      minimumAccessLevel: "write",
      path: advancedPath,
      principalPolicies: [],
      userId: "dave",
    }),
  ).not.toThrow();
});
