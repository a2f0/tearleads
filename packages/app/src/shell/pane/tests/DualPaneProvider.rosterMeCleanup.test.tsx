import { afterEach, expect, test } from "bun:test";
import { deriveBuiltInSystemContainers } from "@tearleads/app-domain/stores/systemContainers";
import {
  type EngineClient,
  getRosterProfileDocumentLocalId,
} from "@tearleads/client-sdk";
import { createEngineDocumentLinks } from "@tearleads/client-sdk/engine-workflows";
import { act, waitFor } from "@testing-library/react";
import invariant from "invariant";
import { type ComponentProps, useLayoutEffect } from "react";
import { settleAppTestRuntimeInAct } from "../../../../test/helpers/appRuntimeIdle";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  DUAL_PANE_TEST_TIMEOUT_MS,
  getPaneRoot,
  renderDualPane,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { cleanupPaneTestEnvironment } from "../../../../test/helpers/pane/paneTestUtils";
import {
  canMoveDocumentToContainerByRules,
  createExplorerContainerRulesContext,
} from "../../../mini-apps/explorer/model/containerRules";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useUserSystemContainers } from "../../../providers/system-bootstrap/UserSystemContainersProvider";
import { getSelfContactLocalId } from "../../../stores/contacts/contactStore";
import { loadCurrentSelfContactIdentityFromEngine } from "../../../stores/contacts/currentSelfContactIdentity";
import { useDeviceFirstContainerContents } from "../../../stores/device-first/DeviceFirstProvider";
import { usePaneSide } from "../dual-pane";
import { PaneProvider } from "../runtime/PaneProvider";

const WAIT_OPTIONS = { timeout: DUAL_PANE_TEST_TIMEOUT_MS };
afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

function InactiveRightPane(props: ComponentProps<typeof PaneProvider>) {
  return <PaneProvider {...props} autoProvisionEnabled={false} />;
}

function captureRegisteredPane() {
  type State = {
    appData: ReturnType<typeof useTearleadsRuntime>;
    engineClient: EngineClient | null;
    sdk: ReturnType<typeof useTearleads>;
    systemContainers: ReturnType<typeof useUserSystemContainers>;
    tree: ReturnType<typeof useDeviceFirstContainerContents>["containerStore"];
  };
  let latest: State | null = null;
  function Probe() {
    const side = usePaneSide();
    const sdk = useTearleads();
    const engineClient = useIdentityEngineClient();
    const appData = useTearleadsRuntime();
    const systemContainers = useUserSystemContainers();
    const { containerStore: tree } = useDeviceFirstContainerContents();
    useLayoutEffect(() => {
      if (side === "left") {
        latest = { appData, engineClient, sdk, systemContainers, tree };
      }
    });
    return null;
  }
  return {
    Probe,
    get: () => {
      invariant(latest, "Registered pane was not captured");
      return latest;
    },
  };
}

async function readDocumentState(client: EngineClient, localId: string) {
  const res = await client.dispatch({ localId, method: "readDocument" });
  if (res.kind !== "documentRead") return null;
  return {
    documentKind: res.document.documentKind,
    fields: res.document.fields,
    text: res.document.text,
  };
}

async function prepareRegisteredContacts() {
  const probe = captureRegisteredPane();
  const view = renderDualPane({
    autoProvisionRight: false,
    rightPaneProvider: InactiveRightPane,
    children: <probe.Probe />,
  });
  await waitForSinglePaneProvisioning(getPaneRoot(view, "left"));
  await waitForPersonalBootstrap();
  const { appData, engineClient, sdk, systemContainers, tree } = probe.get();
  invariant(engineClient, "Missing Rust engine client");
  const { organizationId, userId } = appData.auth;
  const fingerprint = appData.crypto.signingFingerprint;
  invariant(
    organizationId && userId && fingerprint,
    "Missing registered identity",
  );
  const selfId = getSelfContactLocalId(fingerprint);
  const profileId = getRosterProfileDocumentLocalId({ organizationId, userId });
  const allDocs = await engineClient.dispatch({ method: "listAllDocuments" });
  invariant(allDocs.kind === "allDocuments", "Expected listAllDocuments");
  const self = allDocs.result.documents.find((doc) => doc.localId === selfId);
  const profile = allDocs.result.documents.find(
    (doc) => doc.localId === profileId,
  );
  invariant(
    self?.documentId && self.containerId,
    "Personal Me was not promoted",
  );
  invariant(
    profile?.documentId && profile.containerId,
    "Registration profile is missing",
  );
  expect(profile.documentId).not.toBe(self.documentId);
  const contactsRes = await engineClient.dispatch({
    containerId: self.containerId,
    method: "listContacts",
  });
  invariant(contactsRes.kind === "contacts", "Expected listContacts");
  expect(contactsRes.contacts.map((entry) => entry.localId)).toEqual([selfId]);
  expect(contactsRes.contacts[0]).toMatchObject({
    firstName: "",
    isSelf: true,
    lastName: "",
    userId,
  });
  const builtInSystemContainers = await deriveBuiltInSystemContainers({
    organizationId,
  });
  const selfContactIdentity = await loadCurrentSelfContactIdentityFromEngine(
    engineClient,
    fingerprint,
  );
  expect(selfContactIdentity.documentId).toBe(self.documentId);
  const rules = createExplorerContainerRulesContext({
    builtInSystemContainers,
    contactsContainerId: self.containerId,
    contactsSystemSlot:
      systemContainers.find((item) => item.kind === "contacts")?.systemSlot ??
      null,
    currentOrganizationId: organizationId,
    selfContactIdentity: {
      identity: selfContactIdentity,
      isCurrent: () => true,
      runWhenCurrent: async (work) => work(),
      status: "ready",
    },
    trashSystemSlot:
      systemContainers.find((item) => item.kind === "trash")?.systemSlot ??
      null,
  });
  const nodes = tree.getSnapshot().nodes;
  const profileSummary = {
    containerId: profile.containerId,
    createdAt: profile.createdAt ?? new Date().toISOString(),
    documentId: profile.documentId,
    documentKind: profile.documentKind,
    id: profile.localId,
    linkedContainerIds: [profile.containerId],
    organizationId: profile.organizationId ?? organizationId,
    preview: "",
    syncState: { status: "synced" as const },
    title: profile.title,
    updatedAt: profile.updatedAt ?? new Date().toISOString(),
  };
  expect(
    canMoveDocumentToContainerByRules(
      rules,
      nodes.find((node) => node.id === profile.containerId),
      nodes.find((node) => node.id === self.containerId),
      profileSummary,
    ),
  ).toBe(true);
  expect(
    await settleAppTestRuntimeInAct({ timeoutMs: DUAL_PANE_TEST_TIMEOUT_MS }),
  ).toBe(true);
  return {
    appData,
    contactsContainerId: self.containerId,
    engineClient,
    profile,
    profileSummary,
    sdk,
    self,
    selfId,
    userId,
  };
}

function listDocumentPurges() {
  return listProxiedApiRequests()
    .filter((request) => {
      const path = new URL(request.url).pathname;
      return path.startsWith("/documents/") && path.endsWith("/purge");
    })
    .map((request) => ({ method: request.method, status: request.status }));
}

test(
  "an unaccepted roster-profile move cannot retire personal Me",
  async () => {
    const release = Promise.withResolvers<void>();
    let profileDocumentId: string | null = null;
    let heldRequests = 0;
    useTestApiAppHandlers({
      holdRequest: (request) => {
        const path = new URL(request.url).pathname;
        if (
          profileDocumentId &&
          request.method === "POST" &&
          [
            `/documents/${profileDocumentId}/link`,
            `/documents/${profileDocumentId}/unlink`,
          ].includes(path)
        ) {
          heldRequests += 1;
          return release.promise;
        }
        return undefined;
      },
    });
    try {
      const f = await prepareRegisteredContacts();
      const beforeSelf = await readDocumentState(
        f.engineClient,
        f.self.localId,
      );
      const beforeProfile = await readDocumentState(
        f.engineClient,
        f.profile.localId,
      );
      expect(beforeSelf).not.toBeNull();
      expect(beforeProfile).not.toBeNull();
      profileDocumentId = f.profile.documentId;
      const links = createEngineDocumentLinks(f.engineClient, f.sdk);
      await act(async () => {
        await links.moveDocumentToContainer({
          expandNode: () => undefined,
          mergeDocumentSummary: () => undefined,
          note: f.profileSummary,
          setLinkedContainerIdsForDocument: () => undefined,
          sourceContainerId: f.profile.containerId,
          targetContainerId: f.contactsContainerId,
        });
      });
      await f.engineClient
        .dispatch({ method: "syncNow" })
        .catch(() => undefined);
      await waitFor(
        () => expect(heldRequests).toBeGreaterThan(0),
        WAIT_OPTIONS,
      );
      expect(listDocumentPurges()).toEqual([]);
      release.resolve();
      await waitFor(
        () =>
          expect(
            listProxiedApiRequests().some(
              (request) =>
                request.method === "POST" &&
                request.status === 409 &&
                new URL(request.url).pathname ===
                  `/documents/${profileDocumentId}/link`,
            ),
          ).toBe(true),
        WAIT_OPTIONS,
      );
      expect(
        await settleAppTestRuntimeInAct({
          timeoutMs: DUAL_PANE_TEST_TIMEOUT_MS,
        }),
      ).toBe(true);
      expect(listDocumentPurges()).toEqual([]);
      const afterSelf = await readDocumentState(f.engineClient, f.self.localId);
      const afterProfile = await readDocumentState(
        f.engineClient,
        f.profile.localId,
      );
      expect(afterSelf).toEqual(beforeSelf);
      expect(afterProfile?.documentKind).toBe(beforeProfile?.documentKind);
      expect(afterProfile?.fields).toEqual(beforeProfile?.fields);
    } finally {
      profileDocumentId = null;
      release.resolve();
    }
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
