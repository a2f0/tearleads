import { expect, test } from "bun:test";
import { ApiClient, type RequestFailure } from "@tearleads/api-client";
import {
  deviceSignerName,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { principalMutationJournalFixture } from "../../../test/helpers/data/principalMutationJournalFixture";
import { PrincipalMutationJournalRepository } from "../../data/persistence/principalMutationJournalRepository";
import { principalMutationJournalScopeId } from "../../data/principals/principalMutationJournal";
import type { PrincipalPolicyReadApi } from "../../workflows/organizations/groupPolicy/groupPolicyMutationContext";
import { clearRemoteSyncState } from "../../workflows/sync/remoteReset";
import {
  buildPrincipalMutationRuntimeScope,
  createPrincipalMutationApiCustody,
  type PrincipalMutationRuntimeScope,
} from "./principalMutationApi";

test("runtime API custody resumes saved bytes after generation replacement and cache reset", async () => {
  const fixture = await principalMutationJournalFixture();
  const sqlite = await createTestExecSql("principal-mutation-api");
  let runtime: PrincipalMutationRuntimeScope = {
    ...fixture.scope,
    database: {},
    generation: 1,
    execSql: sqlite.execSql,
    signingKeyPair: fixture.signingKeyPair,
  };
  const api = new ApiClient(fixture.scope.identityTrustDomain);
  const calls: unknown[] = [];
  let interrupted = true;
  api.commitOrganizationGroupPolicyResult = async function (
    organizationId,
    groupId,
    request,
    options,
  ) {
    expect(this).toBe(api);
    calls.push({ organizationId, groupId, request: structuredClone(request) });
    if (!interrupted) {
      expect(options?.reportErrors).toBe(false);
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      return { ok: true, data: fixture.response };
    }
    return {
      ok: false,
      kind: "outcome-unknown",
      status: null,
      message: "disconnected",
      method: "POST",
      path: "/fixture",
      statusText: "",
      report() {},
    } satisfies RequestFailure;
  };
  const custody = createPrincipalMutationApiCustody({
    api,
    readScope: () => runtime,
  });
  try {
    const first = custody.bind();
    expect(custody.bind()).toBe(first);
    first.setAuthToken("fixture-token");
    await expect(
      first.commitOrganizationGroupPolicy(
        fixture.scope.organizationId,
        fixture.mutation.groupId,
        fixture.mutation.request,
      ),
    ).rejects.toThrow("may have committed");
    expect(calls).toHaveLength(1);
    const scopeId = await principalMutationJournalScopeId(fixture.scope);
    const pending = await new PrincipalMutationJournalRepository(
      sqlite.execSql,
    ).loadPrincipalMutationJournal(scopeId);
    expect(pending).not.toBeNull();
    await clearRemoteSyncState(sqlite.execSql, {
      organizationId: fixture.scope.organizationId,
    });
    expect(
      await new PrincipalMutationJournalRepository(
        sqlite.execSql,
      ).loadPrincipalMutationJournal(scopeId),
    ).toEqual(pending);
    runtime = { ...runtime, generation: 2 };
    await expect(
      first.commitOrganizationGroupPolicyResult(
        fixture.scope.organizationId,
        fixture.mutation.groupId,
        fixture.mutation.request,
      ),
    ).rejects.toThrow("generation expired");
    expect(calls).toHaveLength(1);
    const fresh: PrincipalPolicyReadApi = custody.bind();
    expect(fresh).not.toBe(first);
    interrupted = false;
    if (!fresh.recoverPendingPrincipalMutation)
      throw new Error("Missing runtime journal recovery");
    await fresh.recoverPendingPrincipalMutation(fixture.scope.organizationId);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(
      await new PrincipalMutationJournalRepository(
        sqlite.execSql,
      ).loadPrincipalMutationJournal(scopeId),
    ).toBeNull();
  } finally {
    sqlite.close();
  }
});

test("runtime policy writes fail before HTTP when their trusted journal scope is unavailable", async () => {
  const fixture = await principalMutationJournalFixture();
  const api = new ApiClient(fixture.scope.identityTrustDomain);
  let calls = 0;
  api.commitOrganizationGroupPolicyResult = async () => {
    calls += 1;
    return { ok: true, data: fixture.response };
  };
  const bound = createPrincipalMutationApiCustody({
    api,
    readScope: () => null,
  }).bind();
  expect(
    await bound.readPendingPrincipalMutation(fixture.scope.organizationId),
  ).toBeNull();
  await expect(
    bound.commitOrganizationGroupPolicyResult(
      fixture.scope.organizationId,
      fixture.mutation.groupId,
      fixture.mutation.request,
    ),
  ).rejects.toThrow("trusted API origin");
  expect(calls).toBe(0);
});

test("the nullable policy API returns known refusal or exact success for group sharing", async () => {
  const fixture = await principalMutationJournalFixture();
  const sqlite = await createTestExecSql("nullable-policy-journal");
  const scope: PrincipalMutationRuntimeScope = {
    ...fixture.scope,
    database: {},
    generation: 1,
    execSql: sqlite.execSql,
    signingKeyPair: fixture.signingKeyPair,
  };
  const api = new ApiClient(fixture.scope.identityTrustDomain);
  let allowed = false;
  api.commitOrganizationGroupPolicyResult = async () =>
    allowed
      ? { ok: true, data: fixture.response }
      : {
          ok: false,
          kind: "http",
          status: 403,
          statusText: "Forbidden",
          message: "Refused",
          method: "POST",
          path: "/fixture",
          report() {},
        };
  const bound = createPrincipalMutationApiCustody({
    api,
    readScope: () => scope,
  }).bind();
  const commit = () =>
    bound.commitOrganizationGroupPolicy(
      fixture.scope.organizationId,
      fixture.mutation.groupId,
      fixture.mutation.request,
    );
  try {
    expect(await commit()).toBeNull();
    expect(
      await bound.readPendingPrincipalMutation(fixture.scope.organizationId),
    ).toBeNull();
    allowed = true;
    expect(await commit()).toEqual(fixture.response);
    expect(
      await bound.readPendingPrincipalMutation(fixture.scope.organizationId),
    ).toBeNull();
  } finally {
    sqlite.close();
  }
});

test("buildPrincipalMutationRuntimeScope falls back to device key and fingerprint on seedless installs", async () => {
  const deviceSigning = generateSigningSeedAndKeyPair();
  const rootSigning = generateSigningSeedAndKeyPair();
  const deviceFingerprint = await toFingerprint(deviceSigning.signingPublicKey);
  const rootFingerprint = await toFingerprint(rootSigning.signingPublicKey);
  const deviceId = "44444444-4444-4444-8444-444444444444";
  const artifactSigner = {
    deviceName: deviceSignerName({ deviceId, stateHash: "a".repeat(64) }),
    fingerprint: deviceFingerprint,
    privateKey: deviceSigning.signingPrivateKey,
    publicKey: deviceSigning.signingPublicKey,
  };
  const sqlite = await createTestExecSql("principal-scope-seedless");
  try {
    const seedlessScope = buildPrincipalMutationRuntimeScope({
      artifactSigner,
      database: {},
      databaseReady: true,
      execSql: () => sqlite.execSql,
      generation: 1,
      identityTrustDomain: "https://api.example.test",
      isAuthenticated: true,
      signingFingerprint: rootFingerprint,
      signingKeyPair: null,
      userId: "user-1",
    });
    expect(seedlessScope).not.toBeNull();
    expect(seedlessScope?.signingFingerprint).toBe(deviceFingerprint);
    expect(seedlessScope?.signingKeyPair).toEqual({
      signingPrivateKey: deviceSigning.signingPrivateKey,
      signingPublicKey: deviceSigning.signingPublicKey,
    });
    expect(seedlessScope?.deviceSigner).toEqual({
      deviceId,
      fingerprint: deviceFingerprint,
    });

    const seedBackedScope = buildPrincipalMutationRuntimeScope({
      artifactSigner,
      database: {},
      databaseReady: true,
      execSql: () => sqlite.execSql,
      generation: 1,
      identityTrustDomain: "https://api.example.test",
      isAuthenticated: true,
      signingFingerprint: rootFingerprint,
      signingKeyPair: rootSigning,
      userId: "user-1",
    });
    expect(seedBackedScope?.signingFingerprint).toBe(rootFingerprint);
    expect(seedBackedScope?.signingKeyPair).toBe(rootSigning);
  } finally {
    sqlite.close();
  }
});

test("runtime API custody rebinds when deviceSigner changes across hydration or session renewal", async () => {
  const fixture = await principalMutationJournalFixture();
  const sqlite = await createTestExecSql("principal-scope-device-signer");
  let scope: PrincipalMutationRuntimeScope = {
    ...fixture.scope,
    database: {},
    deviceSigner: null,
    generation: 1,
    execSql: sqlite.execSql,
    signingKeyPair: fixture.signingKeyPair,
  };
  const api = new ApiClient(fixture.scope.identityTrustDomain);
  const custody = createPrincipalMutationApiCustody({
    api,
    readScope: () => scope,
  });
  try {
    const initial = custody.bind();
    expect(custody.bind()).toBe(initial);

    scope = {
      ...scope,
      deviceSigner: {
        deviceId: "11111111-1111-4111-8111-111111111111",
        fingerprint: "a".repeat(64),
      },
    };
    const hydrated = custody.bind();
    expect(hydrated).not.toBe(initial);
    expect(custody.bind()).toBe(hydrated);

    scope = {
      ...scope,
      deviceSigner: {
        deviceId: "22222222-2222-4222-8222-222222222222",
        fingerprint: "b".repeat(64),
      },
    };
    const rotated = custody.bind();
    expect(rotated).not.toBe(hydrated);

    scope = { ...scope, deviceSigner: null };
    expect(custody.bind()).not.toBe(rotated);
  } finally {
    sqlite.close();
  }
});
