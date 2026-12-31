import { expect, spyOn, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { PrincipalPolicySnapshotPageResponseSchema } from "@tearleads/validators/response";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { getDefaultOrganizationId } from "../../../test/helpers/organizations/organizationMembership";
import {
  getPolicy,
  registerAndAuthenticateUsers,
} from "../../../test/helpers/principalPolicyReadFixtures";
import { principalHistoryPreparationFixture } from "../../../test/helpers/principals/principalHistoryPreparation";
import { requestPreparedPrincipalPolicy } from "../../../test/helpers/principals/principalHistoryRequest";
import * as containerKeys from "../../access/read/containerKekStore";
import { routeApp } from "../../routeApp";
import {
  issueProjectionPolicyHistoryGrant,
  type ProjectionPolicyHistoryGrant,
} from "../../workflows/principals/projection/projectionPolicyHistoryGrant";

test("document history access does not load container keys", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const root = await bootstrapRoot(owner);
  const document = await createDocument({ owner, root });
  const history = await principalHistoryPreparationFixture({ versions: 1 });
  const grant = issueProjectionPolicyHistoryGrant({
    organizationId: await getDefaultOrganizationId(owner.userId),
    objectKind: "document",
    objectId: document.id,
    userId: owner.userId,
    head: history.head,
  });
  const keys = spyOn(
    containerKeys,
    "getContainerKeyEpochById",
  ).mockImplementation(() => {
    throw new Error(
      "Public history authorization must not load container keys",
    );
  });
  try {
    const response = await requestPreparedPrincipalPolicy(
      `/principals/history?${new URLSearchParams({ grant })}`,
      { headers: { Authorization: `Bearer ${owner.token}` } },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(keys).not.toHaveBeenCalled();
  } finally {
    keys.mockRestore();
  }
});

test.each(["container", "document"] as const)(
  "%s-scoped public history checks the reader on every pinned page",
  async (objectKind) => {
    const owner = createTestUser();
    const outsider = createTestUser();
    await registerAndAuthenticateUsers(owner, outsider);
    const root = await bootstrapRoot(owner);
    const objectId =
      objectKind === "container"
        ? root.kekState.containerId
        : (await createDocument({ owner, root })).id;
    const history = await principalHistoryPreparationFixture({ versions: 66 });
    expect(
      (await getPolicy(owner, "group", history.head.principalId)).status,
    ).toBe(403);
    // Exercise a server-issued public read scope with no live group, secret
    // payload or member envelope. This fixture isolates grant enforcement;
    // projectionPolicyEvidenceSources.test covers production source issuance.
    const scope: ProjectionPolicyHistoryGrant = {
      organizationId: await getDefaultOrganizationId(owner.userId),
      objectKind,
      objectId,
      userId: owner.userId,
      head: history.head,
    };
    const grant = issueProjectionPolicyHistoryGrant(scope);
    const request = (token = grant, afterVersion = 0, actor = owner) =>
      requestPreparedPrincipalPolicy(
        `/principals/history?${new URLSearchParams({ grant: token, afterVersion: String(afterVersion) })}`,
        { headers: { Authorization: `Bearer ${actor.token}` } },
      );
    for (const after of [0, 32, 64, 65]) {
      const response = await request(grant, after);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const raw = await response.json();
      const page = PrincipalPolicySnapshotPageResponseSchema.parse(raw);
      expect(page.currentState?.stateHash).toBe(history.head.stateHash);
      expect(page.previousStates.map(({ state }) => state.version)).toEqual(
        Array.from(
          { length: Math.min(32, 65 - after) },
          (_, index) => after + index + 1,
        ),
      );
      expect(raw).not.toHaveProperty("currentPayload");
      expect(raw).not.toHaveProperty("currentMemberEnvelopes");
    }
    // Naming the held head omits only its state; any other hash is served it.
    for (const [knownStateHash, served] of [
      [history.head.stateHash, false],
      ["f".repeat(64), true],
    ] as const) {
      const response = await requestPreparedPrincipalPolicy(
        `/principals/history?${new URLSearchParams({ grant, afterVersion: "32", knownStateHash })}`,
        { headers: { Authorization: `Bearer ${owner.token}` } },
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const page = PrincipalPolicySnapshotPageResponseSchema.parse(
        await response.json(),
      );
      expect(page.currentState?.stateHash ?? null).toBe(
        served ? history.head.stateHash : null,
      );
      expect(page.previousStates).toHaveLength(32);
    }
    expect(
      (
        await requestPreparedPrincipalPolicy(
          `/principals/history?${new URLSearchParams({ grant, knownStateHash: "x" })}`,
          { headers: { Authorization: `Bearer ${owner.token}` } },
        )
      ).status,
    ).toBe(400);
    expect((await request(grant, 32, outsider)).status).toBe(403);
    // A correctly signed scope is insufficient once its user lacks current
    // access; pinning an old head must not freeze authorization.
    const inaccessible = issueProjectionPolicyHistoryGrant({
      ...scope,
      userId: outsider.userId,
    });
    expect((await request(inaccessible, 32, outsider)).status).toBe(403);
    const foreignOrganization = issueProjectionPolicyHistoryGrant({
      ...scope,
      organizationId: crypto.randomUUID(),
    });
    expect((await request(foreignOrganization, 32)).status).toBe(403);
    const wrongVersion = issueProjectionPolicyHistoryGrant({
      ...scope,
      head: { ...scope.head, version: 67 },
    });
    expect((await request(wrongVersion)).status).toBe(409);
    expect((await request(grant, 66)).status).toBe(400);
    expect((await request(grant, -1)).status).toBe(400);
    expect((await request(`${grant}x`)).status).toBe(403);
    expect(
      (await routeApp.request(`/principals/history?grant=${grant}`)).status,
    ).toBe(401);
  },
  20_000,
);
