import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import type {
  OrganizationMembershipResponse,
  OrganizationMembershipsResponse,
} from "@tearleads/validators/response";
import { createDomainScope } from "../../../data/shared/domainScope";
import { getOrCreateOrganizationSyncPauses } from "../../sync";
import {
  appliedOrganizationMembershipsRevision,
  type OrganizationMembershipApi,
  refreshOrganizationMemberships,
  setOrganizationSyncPaused,
} from "./organizationMemberships";

function membership(
  organizationId: string,
  syncPaused: boolean,
): OrganizationMembershipResponse {
  return {
    isPersonalOrganizationOwner: false,
    leaveRequestedAt: null,
    organizationId,
    syncPaused,
  };
}

/** A server whose list the test moves, counting the reads it answers. */
function createServer(initial: OrganizationMembershipsResponse | null) {
  const server = { list: initial, reads: 0 };
  const apiClient: OrganizationMembershipApi = {
    async listOrganizationMemberships() {
      server.reads += 1;
      return server.list;
    },
    async updateOrganizationMembership(organizationId, input) {
      return {
        data: membership(organizationId, input.syncPaused),
        ok: true,
      };
    },
  };
  return { apiClient, server };
}

async function withScope(
  run: (scope: {
    readonly domainScope: ReturnType<typeof createDomainScope>;
    readonly execSql: Awaited<ReturnType<typeof createTestExecSql>>["execSql"];
    readonly resumes: string[];
    readonly host: { resumeSync(): Promise<void> };
    readonly paused: () => string[];
  }) => Promise<void>,
): Promise<void> {
  const { close, execSql } = await createTestExecSql(
    "organization-memberships-revision",
  );
  const domainScope = createDomainScope();
  const resumes: string[] = [];
  try {
    await run({
      domainScope,
      execSql,
      host: {
        async resumeSync() {
          resumes.push("resume");
        },
      },
      paused: () => [
        ...getOrCreateOrganizationSyncPauses(
          domainScope,
        ).pausedOrganizationIds(),
      ],
      resumes,
    });
  } finally {
    close();
  }
}

const PAUSED: OrganizationMembershipsResponse = {
  memberships: [membership("org-a", true)],
  revision: "revision-paused",
};
const RESUMED: OrganizationMembershipsResponse = {
  memberships: [membership("org-a", false)],
  revision: "revision-resumed",
};

test("an acknowledged revision equal to the applied list's re-applies it without a read", async () => {
  await withScope(async ({ domainScope, execSql, host, paused }) => {
    const { apiClient, server } = createServer(PAUSED);
    const input = {
      apiClient,
      domainScope,
      execSql,
      host,
      isCurrent: () => true,
    };

    expect(appliedOrganizationMembershipsRevision(domainScope)).toBeUndefined();
    expect(await refreshOrganizationMemberships(input)).toEqual(
      PAUSED.memberships,
    );
    expect(server.reads).toBe(1);
    expect(appliedOrganizationMembershipsRevision(domainScope)).toBe(
      "revision-paused",
    );

    // The server must not be asked: a read here would return other rows.
    server.list = RESUMED;
    expect(
      await refreshOrganizationMemberships(input, {
        currentRevision: "revision-paused",
      }),
    ).toEqual(PAUSED.memberships);
    expect(server.reads).toBe(1);
    expect(paused()).toEqual(["org-a"]);
    expect(appliedOrganizationMembershipsRevision(domainScope)).toBe(
      "revision-paused",
    );
  });
});

test("an acknowledged revision that differs from the applied list's reads the list", async () => {
  await withScope(async ({ domainScope, execSql, host, paused, resumes }) => {
    const { apiClient, server } = createServer(PAUSED);
    const input = {
      apiClient,
      domainScope,
      execSql,
      host,
      isCurrent: () => true,
    };
    await refreshOrganizationMemberships(input);

    // Resumed on another device while this one was disconnected, its hint lost.
    server.list = RESUMED;
    expect(
      await refreshOrganizationMemberships(input, {
        currentRevision: "revision-resumed",
      }),
    ).toEqual(RESUMED.memberships);
    expect(server.reads).toBe(2);
    expect(paused()).toEqual([]);
    expect(resumes).toEqual(["resume"]);
    expect(appliedOrganizationMembershipsRevision(domainScope)).toBe(
      "revision-resumed",
    );
  });
});

test("a scope holding no list reads, whatever revision the acknowledgement carries", async () => {
  await withScope(async ({ domainScope, execSql, host }) => {
    const { apiClient, server } = createServer(PAUSED);
    const input = {
      apiClient,
      domainScope,
      execSql,
      host,
      isCurrent: () => true,
    };

    await refreshOrganizationMemberships(input, {
      currentRevision: "revision-paused",
    });
    expect(server.reads).toBe(1);

    // Another scope, such as a restart or another identity, holds none either.
    const other = createDomainScope();
    expect(appliedOrganizationMembershipsRevision(other)).toBeUndefined();
    await refreshOrganizationMemberships(
      { ...input, domainScope: other },
      { currentRevision: "revision-paused" },
    );
    expect(server.reads).toBe(2);
  });
});

test("a list served without a usable revision is never held, so every acknowledgement reads", async () => {
  await withScope(async ({ domainScope, execSql, host }) => {
    const { apiClient, server } = createServer({
      memberships: PAUSED.memberships,
    });
    const input = {
      apiClient,
      domainScope,
      execSql,
      host,
      isCurrent: () => true,
    };

    for (const revision of [undefined, "", "x".repeat(129)]) {
      server.list =
        revision === undefined
          ? { memberships: PAUSED.memberships }
          : { memberships: PAUSED.memberships, revision };
      const before = server.reads;
      await refreshOrganizationMemberships(input);
      expect(
        appliedOrganizationMembershipsRevision(domainScope),
      ).toBeUndefined();
      await refreshOrganizationMemberships(input, {
        currentRevision: revision,
      });
      expect(server.reads).toBe(before + 2);
    }

    // A refresh with no acknowledged revision always reads, held list or not.
    server.list = PAUSED;
    await refreshOrganizationMemberships(input);
    const held = server.reads;
    await refreshOrganizationMemberships(input);
    await refreshOrganizationMemberships(input, {});
    expect(server.reads).toBe(held + 2);
  });
});

test("re-applying the held list does what the read would: it undoes a local choice the server no longer lists", async () => {
  await withScope(async ({ domainScope, execSql, host, paused, resumes }) => {
    const { apiClient, server } = createServer(RESUMED);
    const input = {
      apiClient,
      domainScope,
      execSql,
      host,
      isCurrent: () => true,
    };
    await refreshOrganizationMemberships(input);
    expect(paused()).toEqual([]);

    // Paused here, then resumed on another device: the server is back at the
    // rows this scope holds, and both hints were lost.
    await setOrganizationSyncPaused({
      ...input,
      organizationId: "org-a",
      paused: true,
    });
    expect(paused()).toEqual(["org-a"]);

    await refreshOrganizationMemberships(input, {
      currentRevision: "revision-resumed",
    });
    expect(server.reads).toBe(1);
    expect(paused()).toEqual([]);
    expect(resumes).toEqual(["resume"]);
  });
});

test("a read that finishes first replaces the held list, so a stale acknowledged revision reads", async () => {
  await withScope(async ({ domainScope, execSql, host, paused }) => {
    const { apiClient, server } = createServer(PAUSED);
    const input = {
      apiClient,
      domainScope,
      execSql,
      host,
      isCurrent: () => true,
    };
    await refreshOrganizationMemberships(input);

    // A hint-driven read is queued ahead of the acknowledgement's refresh,
    // whose revision the server read before the change.
    server.list = RESUMED;
    const hinted = refreshOrganizationMemberships(input);
    const acknowledged = refreshOrganizationMemberships(input, {
      currentRevision: "revision-paused",
    });
    expect(await hinted).toEqual(RESUMED.memberships);
    expect(await acknowledged).toEqual(RESUMED.memberships);
    expect(server.reads).toBe(3);
    expect(paused()).toEqual([]);
  });
});

test("a list that failed to apply is not held", async () => {
  await withScope(async ({ domainScope, execSql, paused }) => {
    const { apiClient, server } = createServer(PAUSED);
    let failResume = false;
    const host = {
      async resumeSync() {
        if (failResume) throw new Error("resume failed");
      },
    };
    const input = {
      apiClient,
      domainScope,
      execSql,
      host,
      isCurrent: () => true,
    };
    await refreshOrganizationMemberships(input);

    server.list = RESUMED;
    failResume = true;
    await expect(refreshOrganizationMemberships(input)).rejects.toThrow(
      "resume failed",
    );
    expect(appliedOrganizationMembershipsRevision(domainScope)).toBeUndefined();

    // Neither the list that failed nor the one before it answers for a read.
    failResume = false;
    for (const currentRevision of ["revision-resumed", "revision-paused"]) {
      const before = server.reads;
      await refreshOrganizationMemberships(input, { currentRevision });
      expect(server.reads).toBe(before + 1);
    }
    expect(paused()).toEqual([]);
  });
});

test("a hint's read that fails leaves no list held, so the acknowledgement after it reads", async () => {
  await withScope(async ({ domainScope, execSql, host, paused }) => {
    const { apiClient, server } = createServer(PAUSED);
    const input = {
      apiClient,
      domainScope,
      execSql,
      host,
      isCurrent: () => true,
    };
    await refreshOrganizationMemberships(input);
    expect(appliedOrganizationMembershipsRevision(domainScope)).toBe(
      "revision-paused",
    );

    // The list changes and its hint arrives, but the hint's read fails.
    server.list = null;
    expect(await refreshOrganizationMemberships(input)).toBeNull();
    expect(appliedOrganizationMembershipsRevision(domainScope)).toBeUndefined();

    // The hub read its revision before the change committed, so the
    // acknowledgement still names the old one. It must not stand in for the
    // read the hint lost.
    server.list = RESUMED;
    expect(
      await refreshOrganizationMemberships(input, {
        currentRevision: "revision-paused",
      }),
    ).toEqual(RESUMED.memberships);
    expect(server.reads).toBe(3);
    expect(paused()).toEqual([]);
  });
});
