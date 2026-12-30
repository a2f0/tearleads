import { describe, expect, test } from "bun:test";
import { generateSigningKeyPair } from "@tearleads/crypto";
import { SESSION_ERROR_CODES } from "@tearleads/validators/response";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import type { Tearleads } from "../../Tearleads";
import type { EngineShellSessionRenewer } from "../session/engineShellSession";
import { createEngineRuntimeShell } from "./engineRuntimeShell";

function startTicketServer(beforeRefusal: () => unknown = () => undefined) {
  const seenAuthHeaders: Array<string | null> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const auth = request.headers.get("authorization");
      seenAuthHeaders.push(auth);
      if (auth === "Bearer fresh-token") {
        return Response.json({ ticket: "ticket-renewed" });
      }
      await beforeRefusal();
      return Response.json(
        {
          code: SESSION_ERROR_CODES.refreshRequired,
          error: "Session expired",
        },
        { status: 401 },
      );
    },
  });
  return { seenAuthHeaders, server };
}

function createSignedInShell(input: {
  readonly apiBaseUrl: string;
  readonly automaticSessionRenewal?: boolean | undefined;
  readonly onSessionExpired?: EngineShellSessionRenewer | undefined;
}) {
  const signingKeyPair = generateSigningKeyPair(new Uint8Array(32).fill(7));
  const shell = createEngineRuntimeShell({
    apiBaseUrl: input.apiBaseUrl,
    automaticSessionRenewal: input.automaticSessionRenewal,
    identity: { signingKeyPair },
    logger: quietLogger,
    onSessionExpired: input.onSessionExpired,
  });
  shell.session.setContext({
    authToken: "stale-token",
    defaultOrganizationId: "org-1",
    isAuthenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  return shell;
}

describe("createEngineRuntimeShell 401 session renewal", () => {
  const renewedAs = (authToken: string) => ({ authToken, userId: "user-1" });

  test.each<
    [string, { before?: (shell: Tearleads) => unknown; during?: string }]
  >([
    [
      "the engine's renewal is adopted before its refusal arrives",
      {
        before: (shell) =>
          shell.session.adoptRenewal("stale-token", renewedAs("fresh-token")),
      },
    ],
    [
      "the host signs in for the engine before its refusal arrives",
      { before: (shell) => shell.session.renewExpired() },
    ],
    [
      "a renewal is adopted while the host signs in",
      { during: "adopted-token" },
    ],
  ])("retries a request when %s", async (_name, { before, during }) => {
    const { seenAuthHeaders, server } = startTicketServer(() =>
      before?.(shell),
    );
    const shell: Tearleads = createSignedInShell({
      apiBaseUrl: server.url.origin,
      onSessionExpired: async () => {
        if (during) {
          shell.session.adoptRenewal("stale-token", renewedAs(during));
        }
        return { context: renewedAs("fresh-token"), status: "renewed" };
      },
    });
    try {
      await expect(shell.requestWebSocketTicket()).resolves.toBe(
        "ticket-renewed",
      );
      expect(seenAuthHeaders).toEqual([
        "Bearer stale-token",
        "Bearer fresh-token",
      ]);
    } finally {
      shell.dispose();
      await server.stop(true);
    }
  });

  test("renews an expired token in place, preserves domainScope, and retries the request", async () => {
    const { seenAuthHeaders, server } = startTicketServer();
    let renewalCalls = 0;
    const shell = createSignedInShell({
      apiBaseUrl: server.url.origin,
      onSessionExpired: async () => {
        renewalCalls += 1;
        return {
          context: {
            authToken: "fresh-token",
            defaultOrganizationId: "org-1",
            isAuthenticated: true,
            organizationId: "org-1",
            userId: "user-1",
          },
          status: "renewed",
        };
      },
    });
    const scopeBefore = shell.domainScope;
    try {
      await expect(shell.requestWebSocketTicket()).resolves.toBe(
        "ticket-renewed",
      );
      expect(renewalCalls).toBe(1);
      expect(seenAuthHeaders).toEqual([
        "Bearer stale-token",
        "Bearer fresh-token",
      ]);
      expect(shell.session.authToken).toBe("fresh-token");
      expect(shell.session.isAuthenticated).toBe(true);
      expect(shell.domainScope).toBe(scopeBefore);
    } finally {
      shell.dispose();
      await server.stop(true);
    }
  });

  test("does not retry under a token that no renewal explains", async () => {
    const { seenAuthHeaders, server } = startTicketServer();
    const shell: Tearleads = createSignedInShell({
      apiBaseUrl: server.url.origin,
      onSessionExpired: async () => {
        shell.session.setAuthToken("fresh-token");
        return { status: "refused" };
      },
    });
    try {
      await expect(shell.requestWebSocketTicket()).resolves.toBeNull();
      expect(seenAuthHeaders).toEqual(["Bearer stale-token"]);
      expect(shell.session.authToken).toBe("fresh-token");
    } finally {
      shell.dispose();
      await server.stop(true);
    }
  });

  test("coalesces concurrent 401 renewals into one host callback", async () => {
    const { server } = startTicketServer();
    let renewalCalls = 0;
    const gate = Promise.withResolvers<void>();
    const shell = createSignedInShell({
      apiBaseUrl: server.url.origin,
      onSessionExpired: async () => {
        renewalCalls += 1;
        await gate.promise;
        return {
          context: {
            authToken: "fresh-token",
            isAuthenticated: true,
            userId: "user-1",
          },
          status: "renewed",
        };
      },
    });
    try {
      const first = shell.requestWebSocketTicket();
      const second = shell.requestWebSocketTicket();
      await Bun.sleep(10);
      gate.resolve();
      await expect(Promise.all([first, second])).resolves.toEqual([
        "ticket-renewed",
        "ticket-renewed",
      ]);
      expect(renewalCalls).toBe(1);
      expect(shell.session.authToken).toBe("fresh-token");
    } finally {
      shell.dispose();
      await server.stop(true);
    }
  });

  test.each([
    {
      expectRemoved: false,
      label: "missing renewer",
      onSessionExpired: undefined,
    },
    {
      expectRemoved: true,
      label: "device_removed refusal",
      onSessionExpired: async () => ({
        signInRefusal: "device_removed" as const,
        status: "refused" as const,
      }),
    },
    {
      expectRemoved: false,
      label: "mismatched userId",
      onSessionExpired: async () => ({
        context: {
          authToken: "fresh-token",
          isAuthenticated: true,
          userId: "other-user",
        },
        status: "renewed" as const,
      }),
    },
    {
      expectRemoved: false,
      label: "renewer rejection",
      onSessionExpired: async () => {
        throw new Error("renewal transport failed");
      },
    },
  ])("fails closed and clears auth on $label", async (scenario) => {
    const { seenAuthHeaders, server } = startTicketServer();
    const shell = createSignedInShell({
      apiBaseUrl: server.url.origin,
      onSessionExpired: scenario.onSessionExpired,
    });
    const scopeBefore = shell.domainScope;
    try {
      await expect(shell.requestWebSocketTicket()).resolves.toBeNull();
      expect(seenAuthHeaders).toEqual(["Bearer stale-token"]);
      expect(shell.session.authToken).toBeNull();
      expect(shell.session.isAuthenticated).toBe(false);
      expect(shell.session.deviceSignInRemoved).toBe(scenario.expectRemoved);
      expect(shell.domainScope).not.toBe(scopeBefore);
    } finally {
      shell.dispose();
      await server.stop(true);
    }
  });

  test("skips onSessionExpired when automaticSessionRenewal is false", async () => {
    const { seenAuthHeaders, server } = startTicketServer();
    let renewalCalls = 0;
    const shell = createSignedInShell({
      apiBaseUrl: server.url.origin,
      automaticSessionRenewal: false,
      onSessionExpired: async () => {
        renewalCalls += 1;
        return {
          context: {
            authToken: "fresh-token",
            isAuthenticated: true,
            userId: "user-1",
          },
          status: "renewed",
        };
      },
    });
    try {
      await expect(shell.requestWebSocketTicket()).resolves.toBeNull();
      expect(renewalCalls).toBe(0);
      expect(seenAuthHeaders).toEqual(["Bearer stale-token"]);
    } finally {
      shell.dispose();
      await server.stop(true);
    }
  });
});

describe("createEngineRuntimeShell retired twoFactor facade", () => {
  test("fails closed on every async method and keeps a null no-op snapshot store", async () => {
    const shell = createEngineRuntimeShell({
      apiBaseUrl: "https://api.example.test",
      logger: quietLogger,
    });
    try {
      expect(shell.twoFactor.snapshot).toBeNull();
      const unsubscribe = shell.twoFactor.subscribe(() => undefined);
      expect(unsubscribe()).toBeUndefined();

      const cases: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
        ["status", () => shell.twoFactor.status()],
        ["beginSetup", () => shell.twoFactor.beginSetup()],
        ["enable", () => shell.twoFactor.enable("123456")],
        [
          "disable",
          () =>
            shell.twoFactor.disable({
              code: "123456",
              method: "totp",
            }),
        ],
        [
          "regenerateRecoveryCodes",
          () =>
            shell.twoFactor.regenerateRecoveryCodes({
              code: "123456",
              method: "totp",
            }),
        ],
      ];
      for (const [method, invoke] of cases) {
        await expect(invoke()).rejects.toThrow(
          `Legacy Tearleads.twoFactor.${method}() is unavailable in rust-engine mode; dispatch via EngineClient instead.`,
        );
      }
    } finally {
      shell.dispose();
    }
  });
});
