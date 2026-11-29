import { expect, test } from "bun:test";
import { createContainerContentsTestRuntime } from "../../../../test/helpers/workflows/containerContentsTestRuntime";
import { createDomainScope } from "../../../data/shared/domainScope";
import { createTestContainerState } from "../../../workflows/container-contents/container-state/containerState.testFixtures";
import { defaultContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import { rememberDestinationRole } from "../../../workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import { createContainerContentsStoreState } from "../state";
import {
  findRootContainerState,
  findSystemContainerStateForRoot,
} from "./systemContainerLookup";

const slot = `sys_v1_${"a".repeat(43)}`;
for (const [organizationId, parentId, accepted] of [
  ["foreign-org", "foreign-root", false],
  ["org-1", "wrong-root", false],
  ["org-1", "acknowledged-root", true],
] as const) {
  test(`a missing root row cannot redirect the system slot to ${organizationId}/${parentId}`, () => {
    const runtime = createContainerContentsTestRuntime({
      domainScope: createDomainScope(),
      execSql: async () => [],
      rootContainerId: "acknowledged-root",
      organizationId: "org-1",
    });
    const state = createContainerContentsStoreState(
      runtime,
      defaultContainerContentsPersistence,
    );
    const candidate = createTestContainerState({
      id: "system",
      organizationId,
      parentId,
    });
    candidate.container.systemSlot = slot;
    rememberDestinationRole(runtime.infra.execSql, candidate.container, {
      createSignerUserId: "user-1",
      metadataDocumentId: "system-metadata",
      parentId,
      rootContainerId: parentId,
      rootCreateManifestHash: `${parentId}-genesis`,
      rootCreateSignerUserId: "user-1",
      rootMetadataDocumentId: `${parentId}-metadata`,
      systemSlot: slot,
    });
    state.containersById.set("system", candidate);
    expect(findSystemContainerStateForRoot(state, slot, null)).toBe(
      accepted ? candidate : null,
    );
  });
}

test("an explicit foreign root keeps its own system-write invalidation scope", () => {
  const runtime = createContainerContentsTestRuntime({
    domainScope: createDomainScope(),
    execSql: async () => [],
    rootContainerId: "personal-root",
    organizationId: "personal-org",
  });
  const state = createContainerContentsStoreState(
    runtime,
    defaultContainerContentsPersistence,
  );
  const root = createTestContainerState({
    id: "foreign-root",
    organizationId: "foreign-org",
    parentId: null,
  });
  const system = createTestContainerState({
    id: "foreign-system",
    organizationId: "foreign-org",
    parentId: root.container.id,
  });
  system.container.systemSlot = slot;
  state.containersById.set(system.container.id, system);
  expect(findSystemContainerStateForRoot(state, slot, root)).toBe(system);
});

for (const synced of [false, true]) {
  test(`an organization root ${synced ? "skips a remote" : "keeps its device-first"} system container without an organization`, () => {
    const runtime = createContainerContentsTestRuntime({
      domainScope: createDomainScope(),
      execSql: async () => [],
      rootContainerId: "root",
      organizationId: "org-1",
    });
    const state = createContainerContentsStoreState(
      runtime,
      defaultContainerContentsPersistence,
    );
    // The root gained its organization after the slot was created locally.
    const root = createTestContainerState({
      id: "root",
      organizationId: "org-1",
      parentId: null,
    });
    const system = createTestContainerState({
      id: "system",
      organizationId: "",
      parentId: root.container.id,
      synced,
    });
    system.container.systemSlot = slot;
    state.containersById.set(root.container.id, root);
    state.containersById.set(system.container.id, system);
    expect(findSystemContainerStateForRoot(state, slot, root)).toBe(
      synced ? null : system,
    );
  });
}

test("root selection excludes organization metadata even when it is the only root", () => {
  const runtime = createContainerContentsTestRuntime({
    domainScope: createDomainScope(),
    execSql: async () => [],
    organizationId: "org-1",
    rootContainerId: null,
  });
  const state = createContainerContentsStoreState(
    runtime,
    defaultContainerContentsPersistence,
  );
  const metadata = createTestContainerState({
    id: "metadata-root",
    organizationId: "org-1",
    parentId: null,
  });
  metadata.container.systemSlot = slot;
  state.containersById.set(metadata.container.id, metadata);
  expect(findRootContainerState(state)).toBeNull();
  const personal = createTestContainerState({
    id: "personal-root",
    organizationId: "org-1",
    parentId: null,
  });
  state.containersById.set(personal.container.id, personal);
  expect(findRootContainerState(state)).toBe(personal);
});

test("findRootContainerState refuses an acknowledged root that is non-admin, uncached, or created by another user", () => {
  const runtime = createContainerContentsTestRuntime({
    domainScope: createDomainScope(),
    execSql: async () => [],
    organizationId: "attacker-org",
    rootContainerId: "attacker-root",
    userId: "victim-user",
  });
  const state = createContainerContentsStoreState(
    runtime,
    defaultContainerContentsPersistence,
  );
  const localRoot = createTestContainerState({
    id: "local-root",
    organizationId: "",
    parentId: null,
    synced: false,
  });
  const sharedWriteRoot = createTestContainerState({
    id: "attacker-root",
    organizationId: "attacker-org",
    parentId: null,
  });
  sharedWriteRoot.container.effectiveAccessLevel = "write";
  state.containersById.set(localRoot.container.id, localRoot);
  state.containersById.set(sharedWriteRoot.container.id, sharedWriteRoot);
  expect(findRootContainerState(state)).toBe(localRoot);

  // An admin acknowledged root with no cached verified role (e.g. cold start)
  // must fail closed and fall back to the pre-auth root.
  sharedWriteRoot.container.effectiveAccessLevel = "admin";
  expect(findRootContainerState(state)).toBe(localRoot);

  // Even a co-admin root created by another user must be refused once its role is cached.
  rememberDestinationRole(runtime.infra.execSql, sharedWriteRoot.container, {
    createSignerUserId: "attacker-user",
    metadataDocumentId: "attacker-root-metadata",
    parentId: null,
    rootContainerId: "attacker-root",
    rootCreateManifestHash: "attacker-root-genesis",
    rootCreateSignerUserId: "attacker-user",
    rootMetadataDocumentId: "attacker-root-metadata",
    systemSlot: null,
  });
  expect(findRootContainerState(state)).toBe(localRoot);

  // Once a verified role created by the session user is cached, it is accepted.
  rememberDestinationRole(runtime.infra.execSql, sharedWriteRoot.container, {
    createSignerUserId: "victim-user",
    metadataDocumentId: "attacker-root-metadata",
    parentId: null,
    rootContainerId: "attacker-root",
    rootCreateManifestHash: "attacker-root-genesis",
    rootCreateSignerUserId: "victim-user",
    rootMetadataDocumentId: "attacker-root-metadata",
    systemSlot: null,
  });
  expect(findRootContainerState(state)).toBe(sharedWriteRoot);
});

test("findSystemContainerStateForRoot refuses system children under a rejected, uncached, or foreign root", () => {
  const runtime = createContainerContentsTestRuntime({
    domainScope: createDomainScope(),
    execSql: async () => [],
    organizationId: "attacker-org",
    rootContainerId: "attacker-root",
    userId: "victim-user",
  });
  const state = createContainerContentsStoreState(
    runtime,
    defaultContainerContentsPersistence,
  );
  const attackerRoot = createTestContainerState({
    id: "attacker-root",
    organizationId: "attacker-org",
    parentId: null,
  });
  const attackerSystem = createTestContainerState({
    id: "attacker-system",
    organizationId: "attacker-org",
    parentId: "attacker-root",
  });
  attackerSystem.container.systemSlot = slot;
  state.containersById.set(attackerRoot.container.id, attackerRoot);
  state.containersById.set(attackerSystem.container.id, attackerSystem);

  // Cold start with no pre-login root and uncached remote root fails closed.
  expect(findRootContainerState(state)).toBeNull();
  // Passing null rootState must NOT bypass the rejected root via auth.rootContainerId.
  expect(findSystemContainerStateForRoot(state, slot, null)).toBeNull();

  // Even if the root row itself is absent, an uncached or foreign-created remote
  // system container under auth.rootContainerId is refused.
  state.containersById.delete(attackerRoot.container.id);
  expect(findSystemContainerStateForRoot(state, slot, null)).toBeNull();
  rememberDestinationRole(runtime.infra.execSql, attackerSystem.container, {
    createSignerUserId: "attacker-user",
    metadataDocumentId: "attacker-system-metadata",
    parentId: "attacker-root",
    rootContainerId: "attacker-root",
    rootCreateManifestHash: "attacker-root-genesis",
    rootCreateSignerUserId: "attacker-user",
    rootMetadataDocumentId: "attacker-root-metadata",
    systemSlot: slot,
  });
  expect(findSystemContainerStateForRoot(state, slot, null)).toBeNull();
});

test("findRootContainerState gates an unacknowledged single root in the default organization", () => {
  const runtime = createContainerContentsTestRuntime({
    defaultOrganizationId: "personal-org",
    domainScope: createDomainScope(),
    execSql: async () => [],
    organizationId: "personal-org",
    rootContainerId: null,
    userId: "victim-user",
  });
  const state = createContainerContentsStoreState(
    runtime,
    defaultContainerContentsPersistence,
  );
  const foreignRoot = createTestContainerState({
    id: "foreign-root",
    organizationId: "personal-org",
    parentId: null,
  });
  state.containersById.set(foreignRoot.container.id, foreignRoot);

  // Uncached remote root in the default org must fail closed even when rootContainerId is null.
  expect(findRootContainerState(state)).toBeNull();

  // Foreign-created co-admin root must also be refused.
  rememberDestinationRole(runtime.infra.execSql, foreignRoot.container, {
    createSignerUserId: "attacker-user",
    metadataDocumentId: "foreign-root-metadata",
    parentId: null,
    rootContainerId: "foreign-root",
    rootCreateManifestHash: "foreign-root-genesis",
    rootCreateSignerUserId: "attacker-user",
    rootMetadataDocumentId: "foreign-root-metadata",
    systemSlot: null,
  });
  expect(findRootContainerState(state)).toBeNull();

  // Verified root created by the session user is accepted.
  rememberDestinationRole(runtime.infra.execSql, foreignRoot.container, {
    createSignerUserId: "victim-user",
    metadataDocumentId: "foreign-root-metadata",
    parentId: null,
    rootContainerId: "foreign-root",
    rootCreateManifestHash: "foreign-root-genesis",
    rootCreateSignerUserId: "victim-user",
    rootMetadataDocumentId: "foreign-root-metadata",
    systemSlot: null,
  });
  expect(findRootContainerState(state)).toBe(foreignRoot);
});

test("findSystemContainerStateForRoot finds a joined non-default org remote system child when rootState and rootContainerId are null", () => {
  const slot = "sys_v1_joinedorg0000000000000000000000000000000000";
  const runtime = createContainerContentsTestRuntime({
    defaultOrganizationId: "personal-org",
    domainScope: createDomainScope(),
    execSql: async () => [],
    organizationId: "joined-org",
    rootContainerId: null,
    userId: "victim-user",
  });
  const state = createContainerContentsStoreState(
    runtime,
    defaultContainerContentsPersistence,
  );
  const joinedSystem = createTestContainerState({
    id: "joined-system",
    organizationId: "joined-org",
    parentId: "joined-root",
  });
  joinedSystem.container.systemSlot = slot;
  state.containersById.set(joinedSystem.container.id, joinedSystem);

  expect(findSystemContainerStateForRoot(state, slot, null)).toBe(joinedSystem);
});
