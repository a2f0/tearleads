import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import { setEngineOrganizationLeaveRequested } from "./engineOrgQueries";
import * as orgSigner from "./engineOrgSigner";
import * as rootRefresh from "./engineRootRefreshWorkflow";

afterEach(() => {
  mock.restore();
});

const ORGANIZATION_ID = "11111111-1111-4111-8111-111111111111";
const FILED = {
  membership: {
    isPersonalOrganizationOwner: false,
    leaveRequestedAt: "2026-06-01T00:00:00.000Z",
    organizationId: ORGANIZATION_ID,
    syncPaused: false,
  },
  outcome: "filed",
};
const NOT_READY = { outcome: "not_ready" };

/** Asks to leave with an engine that gives `answers`, one after the other. */
async function askToLeave(answers: ReadonlyArray<Record<string, unknown>>) {
  const left = [...answers];
  const steps: unknown[] = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      steps.push(input);
      const answer = left.shift();
      if (!answer) throw new Error("asked too often");
      return answer;
    },
  );
  spyOn(rootRefresh, "runEngineRefreshRootLane").mockImplementation(
    async (_client, options) => {
      steps.push(options?.organizationId);
      return true;
    },
  );
  spyOn(orgSigner, "resolveEngineOrgSigner").mockResolvedValue({
    credentials: { deviceId: "device-1", mode: "enrolled" },
  } as unknown as Awaited<ReturnType<typeof orgSigner.resolveEngineOrgSigner>>);
  const tearleads = {
    identity: { signingFingerprint: "fp-bob" },
    runtime: {
      input: () => ({
        auth: { organizationId: "org-open", userId: "user-bob" },
        crypto: {},
      }),
    },
  } as unknown as Tearleads;
  const client = {
    dispatch: async (command: Record<string, unknown>) => {
      steps.push(command);
      return { kind: "ok" };
    },
  } as unknown as EngineClient;
  const result = await setEngineOrganizationLeaveRequested(
    client,
    tearleads,
    ORGANIZATION_ID,
    true,
    undefined,
  );
  return { result, steps };
}

const ASKED = {
  actor: { kind: "enrolledDevice" },
  operation: "leaveOrganization",
  organizationId: ORGANIZATION_ID,
  userId: "user-bob",
};

test("to leave an organization, the page names only the organization", async () => {
  const { result, steps } = await askToLeave([FILED]);
  expect(result).toEqual({ membership: FILED.membership, status: "updated" });
  expect(steps).toEqual([ASKED]);
});

test("a device that does not know the organization yet gets its keys and lists the folders first", async () => {
  const { result, steps } = await askToLeave([NOT_READY, FILED]);
  expect(result.status).toBe("updated");
  expect(steps).toEqual([
    ASKED,
    {
      // Live sync goes on with these, so they name the organization that is open.
      credentials: expect.objectContaining({
        author: expect.objectContaining({ organizationId: "org-open" }),
        onlyIfMissing: true,
      }),
      method: "syncInstallCredentials",
    },
    ORGANIZATION_ID,
    ASKED,
  ]);
});

test("an organization that stays unknown is asked for twice", async () => {
  const { result, steps } = await askToLeave([NOT_READY, NOT_READY]);
  expect(result).toEqual({
    httpStatus: null,
    message: "Organization membership evidence is not synced locally yet.",
    status: "failed",
  });
  expect(steps).toHaveLength(4);
});
