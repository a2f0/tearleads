import { afterEach, expect, mock, test } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  accountNode,
  contactsSpec,
  localNode,
  V1_SLOT,
  V2_SLOT,
} from "./contactsSlot.testUtils";
import {
  planContactsFolds,
  useFoldSupersededContacts,
} from "./foldSupersededContacts";

afterEach(cleanup);

/** A signed-in install that shows `nodes`, with a store that notes each call. */
function renderFolds(nodes: ContainerNode[]) {
  const answers: PromiseWithResolvers<ContainerNode | null>[] = [];
  const ensureSystemContainer = mock(
    (..._args: Parameters<ContainerContentsStore["ensureSystemContainer"]>) => {
      const answer = Promise.withResolvers<ContainerNode | null>();
      answers.push(answer);
      return answer.promise;
    },
  );
  const logError = mock((_message: string | Error, _cause?: unknown) => {});
  const store = { ensureSystemContainer };
  const systemContainers = [contactsSpec()];
  const { rerender } = renderHook(
    (props: { nodes: ContainerNode[]; signedIn: boolean }) =>
      useFoldSupersededContacts({
        currentOrganizationId: "org-1",
        currentRootContainerId: "root-1",
        enabled: true,
        isAuthenticated: props.signedIn,
        logError,
        snapshotNodes: props.nodes,
        snapshotReady: true,
        store,
        systemContainers,
      }),
    { initialProps: { nodes, signedIn: true } },
  );
  return { answers, ensureSystemContainer, logError, rerender };
}

test("a first launch's copy is folded into the account's folder by one call", () => {
  const copy = localNode("local-v1", V1_SLOT);
  const folds = renderFolds([accountNode("account-v2", V2_SLOT), copy]);
  expect(folds.ensureSystemContainer.mock.calls).toEqual([
    [V2_SLOT, "Contacts", { deferRemoteSync: true, localCopyId: "local-v1" }],
  ]);
});

test("a copy that stayed is tried again when the tree changes, never twice at once", async () => {
  const account = accountNode("account-v2", V2_SLOT);
  const copy = localNode("local-v1", V1_SLOT);
  const folds = renderFolds([account, copy]);
  folds.rerender({ nodes: [account, copy], signedIn: true });
  expect(folds.ensureSystemContainer).toHaveBeenCalledTimes(1);

  // The engine left it where it is: the folder's role is not proven yet.
  await act(async () => folds.answers[0]?.resolve(account));
  expect(folds.ensureSystemContainer).toHaveBeenCalledTimes(1);
  folds.rerender({ nodes: [account, copy], signedIn: true });
  expect(folds.ensureSystemContainer).toHaveBeenCalledTimes(2);

  await act(async () => folds.answers[1]?.reject(new Error("closed")));
  expect(folds.logError).toHaveBeenCalledTimes(1);
  folds.rerender({ nodes: [account, copy], signedIn: true });
  expect(folds.ensureSystemContainer).toHaveBeenCalledTimes(3);
  folds.rerender({ nodes: [account], signedIn: true });
  expect(folds.ensureSystemContainer).toHaveBeenCalledTimes(3);
});

test("nothing folds while the install is signed out", () => {
  const folds = renderFolds([localNode("local-v1", V1_SLOT)]);
  folds.rerender({
    nodes: [accountNode("account-v2", V2_SLOT), localNode("local-v1", V1_SLOT)],
    signedIn: false,
  });
  expect(folds.ensureSystemContainer).not.toHaveBeenCalled();
});

function plannedFold(
  spec: UserSystemContainer,
  nodes: ContainerNode[],
): string[] | null {
  const plan = planContactsFolds({
    currentOrganizationId: "org-1",
    currentRootContainerId: "root-1",
    snapshotNodes: nodes,
    systemContainers: [spec],
  });
  return plan && [plan.folderId, ...plan.copies.map((node) => node.id)];
}

test("a local-only pre-enrollment Contacts copy folds into the account's v2 folder", () => {
  const localV1 = localNode("local-v1", V1_SLOT);
  const accountV2 = accountNode("account-v2", V2_SLOT);

  // A first launch's pre-enrollment copy beside the account's v2 folder.
  expect(plannedFold(contactsSpec(), [accountV2, localV1])).toEqual([
    "account-v2",
    "local-v1",
  ]);
  // A copy on the folder's own slot is its twin, which the engine folds.
  expect(
    plannedFold(contactsSpec(), [accountV2, localNode("twin", V2_SLOT)]),
  ).toEqual(["account-v2"]);
});

test("nothing folds until the device holds the account's Contacts folder", () => {
  const localV1 = localNode("local-v1", V1_SLOT);
  const localV2 = localNode("local-v2", V2_SLOT);

  expect(plannedFold(contactsSpec(), [localV1, localV2])).toBeNull();
  // One below another root than the current one is not where the engine looks.
  const elsewhere = { ...accountNode("account-v2", V2_SLOT), parentId: "old" };
  expect(plannedFold(contactsSpec(), [elsewhere, localV1])).toBeNull();
});
