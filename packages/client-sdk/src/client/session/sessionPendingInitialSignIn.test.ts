import { describe, expect, test } from "bun:test";
import {
  AccountSuspendedError,
  TwoFactorLoginError,
} from "@tearleads/api-client";
import { KeyingVerificationError } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { LEGAL_TERMS_VERSION } from "@tearleads/validators/legalTerms";
import {
  createSqlClient,
  setGeneratedIdentity,
} from "../../../test/helpers/data/clientTestSupport";
import { respondToRegistration } from "../../../test/helpers/data/organizationProvisioningResponder";
import { Database } from "../runtime/database";
import { createApi, createSessionHarness } from "./session.testFixtures";

async function registerPendingSession(
  apiOverrides: Parameters<typeof createApi>[0] = {},
  harnessOverrides: Omit<
    Parameters<typeof createSessionHarness>[0],
    "api" | "database"
  > = {},
) {
  const { close, execSql } = await createTestExecSql(
    `session-pending-signin-${crypto.randomUUID()}`,
  );
  const containerId = crypto.randomUUID();
  const api = createApi({
    registerUser: async (...args) => respondToRegistration(args),
    ...apiOverrides,
  });
  const harness = createSessionHarness({
    ...harnessOverrides,
    api,
    database: new Database({
      client: createSqlClient(execSql),
      id: `pending-signin-db-${crypto.randomUUID()}`,
    }),
  });
  await setGeneratedIdentity(harness.identity);
  harness.session.setContainerId(containerId);
  const registered = await harness.session.registerIdentity({
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
  });
  if (!registered || "status" in registered) {
    close();
    throw new Error("Expected registration to succeed");
  }
  return { ...harness, close, containerId, registered };
}

describe("session pendingInitialSignIn", () => {
  test("registration sets pendingInitialSignIn, sign-in clears it, and logout keeps it false", async () => {
    let userId = "";
    let organizationId = "";
    let rootContainerId = "";
    const fixture = await registerPendingSession({
      authenticateWithChallenge: async () => ({
        authenticated: true,
        isRoot: false,
        organizationId,
        rootContainerId,
        token: "token-1",
        userId,
        wsTicket: "ws-ticket-1",
      }),
    });
    try {
      userId = fixture.registered.userId;
      organizationId = fixture.registered.organizationId;
      rootContainerId = fixture.registered.containerId;

      expect(fixture.session.isAuthenticated).toBe(false);
      expect(fixture.session.pendingInitialSignIn).toBe(true);
      expect(fixture.session.snapshot.pendingInitialSignIn).toBe(true);
      expect(fixture.session.userIdAcknowledged).toBe(true);

      await expect(
        fixture.session.login(fixture.registered.challenge),
      ).resolves.toBe(true);
      expect(fixture.session.isAuthenticated).toBe(true);
      expect(fixture.session.pendingInitialSignIn).toBe(false);

      fixture.session.logout();
      expect(fixture.session.isAuthenticated).toBe(false);
      expect(fixture.session.userId).toBe(userId);
      expect(fixture.session.pendingInitialSignIn).toBe(false);
    } finally {
      fixture.close();
    }
  });

  test("transient or aborted first login failure preserves pendingInitialSignIn while explicit logout clears it", async () => {
    const fixture = await registerPendingSession({
      authenticate: async () => null,
      authenticateWithChallenge: async () => null,
    });
    try {
      expect(fixture.session.pendingInitialSignIn).toBe(true);

      // Simulates /auth/verify aborting on reload or failing transiently.
      await expect(
        fixture.session.login(fixture.registered.challenge),
      ).resolves.toBe(false);
      expect(fixture.session.isAuthenticated).toBe(false);
      expect(fixture.session.pendingInitialSignIn).toBe(true);

      // Explicit logout clears pendingInitialSignIn.
      fixture.session.logout();
      expect(fixture.session.pendingInitialSignIn).toBe(false);
    } finally {
      fixture.close();
    }
  });

  test("device removal, coded auth refusals, and root-swap refusals clear pendingInitialSignIn", async () => {
    const removedFixture = await registerPendingSession(
      {},
      { deviceSignInKey: async () => ({ status: "removed" }) },
    );
    try {
      await expect(removedFixture.session.login()).resolves.toBe(false);
      expect(removedFixture.session.deviceSignInRemoved).toBe(true);
      expect(removedFixture.session.pendingInitialSignIn).toBe(false);
    } finally {
      removedFixture.close();
    }

    const suspendedFixture = await registerPendingSession({
      authenticate: async () => {
        throw new AccountSuspendedError();
      },
    });
    try {
      await expect(suspendedFixture.session.login()).rejects.toBeInstanceOf(
        AccountSuspendedError,
      );
      expect(suspendedFixture.session.pendingInitialSignIn).toBe(false);
    } finally {
      suspendedFixture.close();
    }

    const twoFactorFixture = await registerPendingSession({
      authenticate: async () => {
        throw new TwoFactorLoginError("two_factor_required");
      },
    });
    try {
      await expect(twoFactorFixture.session.login()).rejects.toBeInstanceOf(
        TwoFactorLoginError,
      );
      expect(twoFactorFixture.session.pendingInitialSignIn).toBe(false);
    } finally {
      twoFactorFixture.close();
    }

    // Restoring a pending first sign-in keeps its registered root
    // acknowledgment and refuses a swapped root on /auth/verify.
    let swappedUserId = "";
    let swappedOrgId = "";
    const swapFixture = await registerPendingSession({
      authenticate: async () => ({
        authenticated: true,
        isRoot: false,
        organizationId: swappedOrgId,
        rootContainerId: "forged-root-container",
        token: "token-forged",
        userId: swappedUserId,
        wsTicket: "ws-forged",
      }),
    });
    try {
      swappedUserId = swapFixture.registered.userId;
      swappedOrgId = swapFixture.registered.organizationId;
      const persisted = { ...swapFixture.session.snapshot };

      const restored = createSessionHarness({
        api: swapFixture.api,
        identity: swapFixture.identity,
      });
      restored.session.setContext(persisted);
      expect(restored.session.pendingInitialSignIn).toBe(true);
      await expect(restored.session.login()).rejects.toBeInstanceOf(
        KeyingVerificationError,
      );
      expect(restored.session.isAuthenticated).toBe(false);
      expect(restored.session.pendingInitialSignIn).toBe(false);
    } finally {
      swapFixture.close();
    }
  });

  test("host setContext preserves pendingInitialSignIn on restore and view updates, and clears on sign-out or reset", async () => {
    const { identity, session } = createSessionHarness();
    await setGeneratedIdentity(identity);

    session.setContext({
      authToken: null,
      containerId: "root-1",
      defaultOrganizationId: "org-1",
      isAuthenticated: false,
      isRoot: false,
      organizationId: "org-1",
      pendingInitialSignIn: true,
      userId: "user-1",
    });
    expect(session.pendingInitialSignIn).toBe(true);

    // Partial view updates keep the pending flag intact.
    session.setContext({ containerId: "root-2" });
    expect(session.pendingInitialSignIn).toBe(true);

    // Signing out through setContext without pendingInitialSignIn clears it.
    session.setContext({ authToken: null, isAuthenticated: false });
    expect(session.pendingInitialSignIn).toBe(false);

    // Resetting userId clears it even if pendingInitialSignIn was passed true.
    session.setContext({
      authToken: null,
      isAuthenticated: false,
      pendingInitialSignIn: true,
      userId: null,
    });
    expect(session.pendingInitialSignIn).toBe(false);
  });
});
