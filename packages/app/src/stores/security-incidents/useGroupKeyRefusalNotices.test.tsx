import { afterEach, expect, test } from "bun:test";
import type {
  EngineClient,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import type { GroupKeyRefusal } from "@tearleads/client-sdk/engine-workflows";
import type { EngineWasmDocumentSummary } from "@tearleads/core/engine-wasm";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/engine/fakeEngineClient";
import {
  makeOrgReadModelStateFixture,
  makeOrgReadModelUserFixture,
} from "../../../test/helpers/engineIntegrationHarness";
import { GroupKeyRefusalPaneBannerView } from "../../shell/layout/GroupKeyRefusalPaneBanner";
import { useNamedGroupKeyRefusals } from "./useGroupKeyRefusalNotices";

afterEach(() => cleanup());

const ORG = "org-1";
const carolInDesign: GroupKeyRefusal = {
  groupId: "grp-design",
  organizationId: ORG,
  reason: "not for the user",
  userId: "carol",
};

function document(
  localId: string,
  documentId: string,
  title: string,
): EngineWasmDocumentSummary {
  return {
    documentId,
    documentKind: "contact",
    localId,
    title,
    updatedAt: "2026-12-01T00:00:00Z",
  };
}

/** A device that holds the roster of one organization, and a contact for Carol. */
function createDevice() {
  const contacts: EngineWasmDocumentSummary[] = [];
  let groupName = "Design";
  const listeners = new Map<string, Set<() => void>>();
  const asked: string[] = [];
  const notify = (slice: string) => {
    for (const listener of listeners.get(slice) ?? []) listener();
  };
  const answers = new Map<string, () => EngineClientCommandResult>();
  answers
    .set("getOrgReadModel", () => ({
      kind: "orgReadModel",
      readModel: {
        appliedCursor: "cur-1",
        dataUsage: null,
        directoryUsers: [
          makeOrgReadModelUserFixture({ userId: "alice" }),
          makeOrgReadModelUserFixture({
            profileDocumentId: "profile-carol",
            userId: "carol",
          }),
        ],
        grants: [],
        groupMembers: [],
        groups: [
          {
            createdAt: "2026-01-01T00:00:00Z",
            groupId: "grp-design",
            isBuiltin: false,
            keyEpoch: 1,
            keyFingerprint: null,
            memberCount: 2,
            membersStateHash: null,
            name: groupName,
            nameUnreadable: false,
            stateHash: "hash",
            stateVersion: 1,
          },
        ],
        organizationId: ORG,
        paused: false,
        requesterIsAdmin: false,
        state: makeOrgReadModelStateFixture(),
      },
    }))
    .set("listAllDocuments", () => ({
      kind: "allDocuments",
      result: { documents: contacts, shards: [], totalCount: contacts.length },
    }))
    .set("listLocalOrganizations", () => ({
      kind: "localOrganizations",
      organizations: [],
    }));
  const { client: base } = createFakeEngineClient({
    dispatch: async (command) => {
      asked.push(command.method);
      const answer = answers.get(command.method);
      if (!answer) throw new Error(`unexpected command: ${command.method}`);
      return answer();
    },
  });
  const client: EngineClient = {
    ...base,
    subscribe: (slice, listener) => {
      const set = listeners.get(slice) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(slice, set);
      return () => set.delete(listener);
    },
  };
  return {
    addContact: (title: string) => {
      contacts.push(document("contact-carol", "profile-carol", title));
      notify("contacts");
    },
    answers,
    asked,
    client,
    renameGroup: (next: string) => {
      groupName = next;
      notify("org-manager");
    },
  };
}

function follow(
  device: ReturnType<typeof createDevice>,
  initial: ReadonlyArray<GroupKeyRefusal>,
) {
  const errors: string[] = [];
  const logError = (message: string) => void errors.push(message);
  const view = renderHook(
    ({ refusals }: { readonly refusals: ReadonlyArray<GroupKeyRefusal> }) =>
      useNamedGroupKeyRefusals({
        client: device.client,
        logError,
        refusals,
        userId: "alice",
      }),
    { initialProps: { refusals: initial } },
  );
  return {
    current: () => view.result.current,
    errors,
    setRefusals: (refusals: ReadonlyArray<GroupKeyRefusal>) =>
      view.rerender({ refusals }),
  };
}

test("a refused group is told by the names that this device holds", async () => {
  const device = createDevice();
  const { current } = follow(device, [carolInDesign]);
  await waitFor(() => expect(current()).toHaveLength(1));
  expect(current()[0]).toMatchObject({ group: "Design", member: "carol" });

  // Carol's contact arrives later, and the group name updates through org-manager.
  act(() => device.addContact("Carol"));
  await waitFor(() => expect(current()[0]?.member).toBe("Carol"));
  act(() => device.renameGroup("Brand"));
  await waitFor(() => expect(current()[0]?.group).toBe("Brand"));
});

test("identical refusal snapshots with a new array reference do not re-fetch", async () => {
  const device = createDevice();
  const { current, setRefusals } = follow(device, [carolInDesign]);
  await waitFor(() => expect(current()).toHaveLength(1));
  const readsAfterFirst = device.asked.length;

  setRefusals([{ ...carolInDesign }]);
  expect(device.asked.length).toBe(readsAfterFirst);
  expect(current()).toHaveLength(1);
});

test("a group that got its new key is not told any more", async () => {
  const { current, setRefusals } = follow(createDevice(), [carolInDesign]);
  await waitFor(() => expect(current()).toHaveLength(1));
  setRefusals([]);
  expect(current()).toEqual([]);
});

test("a device that cannot read its names tells the ids", async () => {
  const device = createDevice();
  device.answers.set("getOrgReadModel", () => {
    throw new Error("closed");
  });
  const { current, errors } = follow(device, [carolInDesign]);
  await waitFor(() => expect(current()).toHaveLength(1));
  expect(current()[0]).toMatchObject({
    group: "grp-design",
    member: "carol",
    organization: null,
  });
  expect(errors).toEqual(["Failed to name the groups that keep an old key"]);
});

test("without a refusal, nothing is read", () => {
  const device = createDevice();
  const { current } = follow(device, []);
  expect(current()).toEqual([]);
  expect(device.asked).toEqual([]);
});

test("dismissed refusal stays hidden while an added refusal is loading names", async () => {
  const device = createDevice();
  const secondRefusal: GroupKeyRefusal = {
    groupId: "grp-members",
    organizationId: ORG,
    reason: "not for the user",
    userId: null,
  };
  let blockSecondLoad: PromiseWithResolvers<void> | null = null;
  const origDispatch = device.client.dispatch;
  const gatedClient: EngineClient = {
    ...device.client,
    dispatch: async (command) => {
      if (blockSecondLoad && command.method === "getOrgReadModel") {
        await blockSecondLoad.promise;
      }
      return origDispatch(command);
    },
  };
  function Harness({
    refusals,
  }: {
    readonly refusals: ReadonlyArray<GroupKeyRefusal>;
  }) {
    const notices = useNamedGroupKeyRefusals({
      client: gatedClient,
      logError: () => undefined,
      refusals,
      userId: "alice",
    });
    return (
      <GroupKeyRefusalPaneBannerView
        notices={notices}
        onOpenSecurity={() => undefined}
        userId="alice"
      />
    );
  }
  const view = render(<Harness refusals={[carolInDesign]} />);
  await waitFor(() => expect(view.container.textContent).toContain("Design"));
  fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
  expect(view.container.textContent).toBe("");

  blockSecondLoad = Promise.withResolvers<void>();
  view.rerender(<Harness refusals={[carolInDesign, secondRefusal]} />);
  // While the updated list is loading names, the dismissed refusal must not resurrect.
  expect(view.container.textContent).toBe("");

  blockSecondLoad.resolve();
  await waitFor(() =>
    expect(view.container.textContent).toContain("grp-members"),
  );
  expect(view.container.textContent).not.toContain("Design");
});

test("changing userId or client clears stale notices even for the same refusals reference", async () => {
  const deviceA = createDevice();
  const deviceB = createDevice();
  const pendingB = Promise.withResolvers<void>();
  const origB = deviceB.client.dispatch;
  const slowClientB: EngineClient = {
    ...deviceB.client,
    dispatch: async (command) => {
      if (command.method === "getOrgReadModel") await pendingB.promise;
      return origB(command);
    },
  };
  const refusals = [carolInDesign];
  const hook = renderHook(
    ({ client, userId }: { client: EngineClient; userId: string | null }) =>
      useNamedGroupKeyRefusals({
        client,
        logError: () => undefined,
        refusals,
        userId,
      }),
    {
      initialProps: {
        client: deviceA.client,
        userId: "alice" as string | null,
      },
    },
  );
  await waitFor(() => expect(hook.result.current).toHaveLength(1));

  hook.rerender({ client: deviceA.client, userId: "bob" });
  expect(hook.result.current).toEqual([]);
  await waitFor(() => expect(hook.result.current).toHaveLength(1));

  hook.rerender({ client: slowClientB, userId: "bob" });
  expect(hook.result.current).toEqual([]);
  pendingB.resolve();
  await waitFor(() => expect(hook.result.current).toHaveLength(1));
});
