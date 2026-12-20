import { afterEach, expect, test } from "bun:test";
import type {
  EngineClient,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import type { GroupKeyRefusal } from "@tearleads/client-sdk/engine-workflows";
import type { EngineWasmDocumentSummary } from "@tearleads/core/engine-wasm";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  makeOrgReadModelStateFixture,
  makeOrgReadModelUserFixture,
} from "../../../test/helpers/engineIntegrationHarness";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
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
            groupId: "grp-design",
            isBuiltin: false,
            keyEpoch: 1,
            keyFingerprint: null,
            memberCount: 2,
            membersStateHash: null,
            name: groupName,
            sortOrder: 0,
            stateHash: "hash",
            stateVersion: 1,
          },
        ],
        organizationId: ORG,
        paused: false,
        state: makeOrgReadModelStateFixture(),
      },
    }))
    .set("listAllDocuments", () => ({
      kind: "allDocuments",
      result: { documents: contacts, shards: [], totalCount: contacts.length },
    }))
    .set("listContainers", () => ({ containers: [], kind: "containers" }))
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

function createSource(initial: ReadonlyArray<GroupKeyRefusal>) {
  const listeners = new Set<() => void>();
  let snapshot = initial;
  return {
    getSnapshot: () => snapshot,
    set: (next: ReadonlyArray<GroupKeyRefusal>) => {
      snapshot = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function follow(
  device: ReturnType<typeof createDevice>,
  source: ReturnType<typeof createSource>,
) {
  const errors: string[] = [];
  const logError = (message: string) => void errors.push(message);
  const view = renderHook(() =>
    useNamedGroupKeyRefusals({
      client: device.client,
      logError,
      source,
      userId: "alice",
    }),
  );
  return { current: () => view.result.current, errors };
}

test("a refused group is told by the names that this device holds", async () => {
  const device = createDevice();
  const { current } = follow(device, createSource([carolInDesign]));
  await waitFor(() => expect(current()).toHaveLength(1));
  expect(current()[0]).toMatchObject({ group: "Design", member: "carol" });

  // Carol's contact arrives later, and the group name updates through org-manager.
  act(() => device.addContact("Carol"));
  await waitFor(() => expect(current()[0]?.member).toBe("Carol"));
  act(() => device.renameGroup("Brand"));
  await waitFor(() => expect(current()[0]?.group).toBe("Brand"));
});

test("a group that got its new key is not told any more", async () => {
  const source = createSource([carolInDesign]);
  const { current } = follow(createDevice(), source);
  await waitFor(() => expect(current()).toHaveLength(1));
  act(() => source.set([]));
  expect(current()).toEqual([]);
});

test("a device that cannot read its names tells the ids", async () => {
  const device = createDevice();
  device.answers.set("getOrgReadModel", () => {
    throw new Error("closed");
  });
  const { current, errors } = follow(device, createSource([carolInDesign]));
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
  const { current } = follow(device, createSource([]));
  expect(current()).toEqual([]);
  expect(device.asked).toEqual([]);
});
