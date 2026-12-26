import { describe, expect, test } from "bun:test";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import {
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
} from "../../../test/helpers/engineIntegrationHarness";
import { createEngineBrowserSeedAccounts } from "./engineSeedAccounts";

interface AuthStepResult {
  readonly data?: Record<string, unknown>;
  readonly error?: string;
  readonly errorCode?: string;
  readonly ok: boolean;
  readonly sensitiveData?: Record<string, unknown>;
  readonly status?: number;
}

function makeLoginOk(
  userId: string,
  orgId: string,
  rootId: string,
  token: string,
): AuthStepResult {
  const base = {
    defaultOrganizationId: orgId,
    rootContainerId: rootId,
    userId,
  };
  return {
    data: base,
    ok: true,
    sensitiveData: { ...base, token },
  };
}

function createSeedTestHarness(
  onAuthOp: (op: string) => AuthStepResult,
  options?: {
    readonly signal?: AbortSignal | undefined;
  },
) {
  const clients: Array<{
    readonly isClosed: () => boolean;
    readonly openedIdentities: () => number;
    readonly ops: string[];
  }> = [];
  const derivedSecrets: Array<{
    readonly encapsulationSecretKey: Uint8Array;
    readonly signingPrivateKey: Uint8Array;
  }> = [];
  const controller = new AbortController();
  const host = createEngineBrowserSeedAccounts({
    acceptedLegalTermsVersion: "2026-01-01",
    apiBaseUrl: "https://api.example.test",
    createEngineClient: async () => {
      const ops: string[] = [];
      let closed = false;
      const harness = createWorkflowTransportHarness({
        onClose() {
          closed = true;
        },
        onCommand(command) {
          if (command.method === "migrateSchema") {
            ops.push("migrateSchema");
            return {
              kind: "migrated",
              result: { appliedCount: 0, schemaVersion: 1, tableCount: 1 },
            };
          }
          if (command.method === "syncStart") {
            ops.push("syncStart");
            return { kind: "syncStatus", status: makeBaseSyncStatus() };
          }
          throw new Error(`Unexpected command ${command.method}`);
        },
        onWorkflow(_kind, op, input) {
          ops.push(`auth:${op}`);
          // Each run would leave a device on the account otherwise.
          if (op === "login") {
            expect(input).toMatchObject({ signInOnly: true });
            expect(input).not.toHaveProperty("rootKeys");
          }
          if (op === "register") {
            expect(input).toHaveProperty("rootSigningKeyFingerprint");
            expect(input).not.toHaveProperty("rootKeys");
          }
          const res = onAuthOp(op);
          return res.ok
            ? {
                data: res.data ?? {},
                ok: true,
                ...(res.sensitiveData
                  ? { sensitiveData: res.sensitiveData }
                  : {}),
              }
            : {
                error: res.error ?? "failed",
                ...(res.errorCode ? { errorCode: res.errorCode } : {}),
                ok: false,
                ...(res.status !== undefined ? { status: res.status } : {}),
              };
        },
      });
      clients.push({
        isClosed: () => closed,
        ops,
        openedIdentities: () =>
          harness.commands.filter((c) => c.method === "openIdentity").length,
      });
      return harness.client;
    },
    deriveIdentityKeys: async (seedPhrase) => {
      const pairs = generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
      derivedSecrets.push({
        encapsulationSecretKey: pairs.encapsulationKeyPair.secretKey,
        signingPrivateKey: pairs.signingKeyPair.signingPrivateKey,
      });
      return {
        ...pairs,
        signingFingerprint: await toFingerprint(
          pairs.signingKeyPair.signingPublicKey,
        ),
      };
    },
    detectDeviceDescriptor: async () => ({ os: "macOS", platform: "web" }),
    identityLinkUrl: "https://app.example.test/identity",
    signal: options?.signal ?? controller.signal,
  });
  return { clients, derivedSecrets, host };
}

function expectAllZero(bytes: Uint8Array): void {
  expect(bytes.every((byte) => byte === 0)).toBe(true);
}

describe("createEngineBrowserSeedAccounts", () => {
  test("registerAccount returns created=false for an existing account and logs out + closes engine", async () => {
    const { clients, derivedSecrets, host } = createSeedTestHarness((op) =>
      op === "login"
        ? makeLoginOk("user-existing", "org-existing", "root-existing", "tok-1")
        : { data: {}, ok: true },
    );

    expect(await host.registerAccount(createIdentitySeedPhrase())).toEqual({
      created: false,
      organizationId: "org-existing",
      userId: "user-existing",
    });
    expect(clients).toHaveLength(1);
    expect(clients[0]?.openedIdentities()).toBe(1);
    expect(derivedSecrets).toHaveLength(1);
    const [firstSecrets] = derivedSecrets;
    if (!firstSecrets) throw new Error("expected derived seed secrets");
    expectAllZero(firstSecrets.signingPrivateKey);
    expectAllZero(firstSecrets.encapsulationSecretKey);
    expect(clients[0]?.ops).toEqual([
      "migrateSchema",
      "syncStart",
      "auth:login",
      "auth:logout",
    ]);
    expect(clients[0]?.isClosed()).toBe(true);
  });

  test("registerAccount registers when login fails with 401/not-found and cleans up every engine", async () => {
    let registered = false;
    const { clients, host } = createSeedTestHarness((op) => {
      if (op === "login") {
        return registered
          ? makeLoginOk("user-new", "org-new", "root-new", "tok-2")
          : {
              error: "HTTP 401 invalid credentials",
              errorCode: "invalid_credentials",
              ok: false,
              status: 401,
            };
      }
      if (op === "register") {
        registered = true;
        return { data: { userId: "user-new" }, ok: true };
      }
      return { data: {}, ok: true };
    });

    expect(await host.registerAccount(createIdentitySeedPhrase())).toEqual({
      created: true,
      organizationId: "org-new",
      userId: "user-new",
    });
    expect(clients).toHaveLength(3);
    expect(clients.every((c) => c.isClosed())).toBe(true);
    expect(clients[1]?.ops).toContain("auth:register");
    expect(clients[2]?.ops).toContain("auth:logout");
  });

  test("registerAccount rethrows transient 5xx/network login failures instead of attempting registration", async () => {
    const { clients, host } = createSeedTestHarness(() => ({
      error: "HTTP 503 service unavailable",
      ok: false,
      status: 503,
    }));

    await expect(
      host.registerAccount(createIdentitySeedPhrase()),
    ).rejects.toThrow(/503/);
    expect(clients).toHaveLength(1);
    expect(clients[0]?.ops).not.toContain("auth:register");
    expect(clients[0]?.isClosed()).toBe(true);
  });

  test("withSession fails closed in Rust engine mode and registerAccount throws when happy-path logout fails", async () => {
    const retired = createSeedTestHarness((op) =>
      op === "login"
        ? makeLoginOk("user-1", "org-1", "root-1", "tok-1")
        : { data: {}, ok: true },
    );
    await expect(
      retired.host.withSession(createIdentitySeedPhrase(), async () => "never"),
    ).rejects.toThrow(/retired in Rust engine mode/i);
    expect(retired.clients).toHaveLength(0);

    const logoutFail = createSeedTestHarness((op) =>
      op === "login"
        ? makeLoginOk("user-2", "org-2", "root-2", "tok-2")
        : { error: "logout failed", ok: false, status: 500 },
    );
    await expect(
      logoutFail.host.registerAccount(createIdentitySeedPhrase()),
    ).rejects.toThrow(/Could not revoke a seed account's session/);
    expect(logoutFail.clients[0]?.isClosed()).toBe(true);
  });

  test("registerAccount logs out and closes newly created client when organizationId is missing", async () => {
    let registered = false;
    const { clients, host } = createSeedTestHarness((op) => {
      if (op === "login") {
        return registered
          ? {
              data: { userId: "user-no-org" },
              ok: true,
              sensitiveData: { token: "tok-no-org", userId: "user-no-org" },
            }
          : {
              error: "HTTP 401 invalid credentials",
              errorCode: "invalid_credentials",
              ok: false,
              status: 401,
            };
      }
      if (op === "register") {
        registered = true;
        return { data: { userId: "user-no-org" }, ok: true };
      }
      return { data: {}, ok: true };
    });

    await expect(
      host.registerAccount(createIdentitySeedPhrase()),
    ).rejects.toThrow(/organization/);
    expect(clients).toHaveLength(3);
    expect(clients[2]?.ops).toContain("auth:logout");
    expect(clients.every((c) => c.isClosed())).toBe(true);
  });

  test("registerAccount logs out and closes the ephemeral engine if signal aborts right after login", async () => {
    const controller = new AbortController();
    const { clients, derivedSecrets, host } = createSeedTestHarness(
      (op) => {
        if (op === "login") {
          controller.abort();
          return makeLoginOk("user-aborted", "org-1", "root-1", "tok-abort");
        }
        return { data: {}, ok: true };
      },
      { signal: controller.signal },
    );

    await expect(
      host.registerAccount(createIdentitySeedPhrase()),
    ).rejects.toThrow();
    expect(clients).toHaveLength(1);
    expect(clients[0]?.ops).toContain("auth:logout");
    expect(clients[0]?.isClosed()).toBe(true);
    expect(derivedSecrets).toHaveLength(1);
    const [abortedSecrets] = derivedSecrets;
    if (!abortedSecrets) throw new Error("expected derived seed secrets");
    expectAllZero(abortedSecrets.signingPrivateKey);
    expectAllZero(abortedSecrets.encapsulationSecretKey);
  });
});
