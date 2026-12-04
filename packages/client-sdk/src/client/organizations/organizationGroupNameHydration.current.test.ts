import { expect, test } from "bun:test";
import { createCurrentOrganizationRuntimeFixture } from "../../../test/helpers/workflows/currentOrganizationRuntime";
import { createInternalRuntimeFixture } from "../../../test/helpers/workflows/internalRuntimeFixtures";
import { hydrateOrganizationGroupNamesForRuntime } from "./organizationGroupNameHydration";

test("runtime group labels use bounded policy recovery through private custody", async () => {
  const f = await createCurrentOrganizationRuntimeFixture();
  try {
    const organizationId = f.signed.artifacts.organizationId;
    const directory = {
      directory: {
        organizationId,
        currentUser: { isOrgAdmin: true },
        users: [],
        profileDocumentId: null,
      },
      groups: [f.signed.admin, f.signed.advanced].map((bundle) => ({
        organizationId,
        groupId: bundle.currentState.principalId,
        createdAt: bundle.currentState.createdAt,
        isBuiltin: true,
        name: "Untrusted name",
        nameUnreadable: false,
        currentState: bundle.currentState,
      })),
      memberGroupId: f.signed.members.currentState.principalId,
      readModelCursor: "cursor",
    };
    const result = await hydrateOrganizationGroupNamesForRuntime(
      createInternalRuntimeFixture(() => f.runtime),
      { organizationId, userId: "founder", runtime: f.runtime },
      f.runtime.state.domainScope,
      directory,
    );
    expect(result?.groups.map((group) => group.name).sort()).toEqual([
      "Admins",
      "Members",
    ]);
    expect(f.fullReads()).toBe(0);
    expect(f.requests.length).toBeGreaterThan(0);
  } finally {
    f.close();
  }
});

test("group name hydration skips safely while enrolled user encryption keys are empty", async () => {
  const f = await createCurrentOrganizationRuntimeFixture();
  try {
    const organizationId = f.signed.artifacts.organizationId;
    const lockedRuntime = {
      ...f.runtime,
      crypto: { ...f.runtime.crypto, userEncryptionSecretKeys: [] },
    };
    const directory = {
      directory: {
        organizationId,
        currentUser: { isOrgAdmin: true },
        users: [],
        profileDocumentId: null,
      },
      groups: [f.signed.admin].map((bundle) => ({
        organizationId,
        groupId: bundle.currentState.principalId,
        createdAt: bundle.currentState.createdAt,
        isBuiltin: true,
        name: "",
        nameUnreadable: false,
        currentState: bundle.currentState,
      })),
      memberGroupId: f.signed.members.currentState.principalId,
      readModelCursor: "cursor",
    };
    const result = await hydrateOrganizationGroupNamesForRuntime(
      createInternalRuntimeFixture(() => lockedRuntime),
      { organizationId, userId: "founder", runtime: lockedRuntime },
      lockedRuntime.state.domainScope,
      directory,
    );
    expect(result).toBe(directory);
    expect(f.requests).toEqual([]);
  } finally {
    f.close();
  }
});

test("group name hydration reads newly adopted user encryption keys from the current runtime", async () => {
  const f = await createCurrentOrganizationRuntimeFixture();
  try {
    const organizationId = f.signed.artifacts.organizationId;
    const staleRuntime = {
      ...f.runtime,
      crypto: { ...f.runtime.crypto, userEncryptionSecretKeys: [] },
    };
    const directory = {
      directory: {
        organizationId,
        currentUser: { isOrgAdmin: true },
        users: [],
        profileDocumentId: null,
      },
      groups: [f.signed.admin].map((bundle) => ({
        organizationId,
        groupId: bundle.currentState.principalId,
        createdAt: bundle.currentState.createdAt,
        isBuiltin: true,
        name: "",
        nameUnreadable: false,
        currentState: bundle.currentState,
      })),
      memberGroupId: f.signed.members.currentState.principalId,
      readModelCursor: "cursor",
    };
    const result = await hydrateOrganizationGroupNamesForRuntime(
      createInternalRuntimeFixture(() => f.runtime),
      { organizationId, userId: "founder", runtime: staleRuntime },
      f.runtime.state.domainScope,
      directory,
    );
    expect(result?.groups.map((group) => group.name)).toEqual(["Admins"]);
  } finally {
    f.close();
  }
});
