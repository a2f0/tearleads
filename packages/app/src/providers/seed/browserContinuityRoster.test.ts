import { afterEach, expect, test } from "bun:test";
import { openReadyContainerTree } from "@tearleads/app-domain/document-types/continuity/contactsContainer";
import { loadContinuityAssetsFromReader } from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import { captureContinuityScope } from "@tearleads/app-domain/document-types/continuity/continuityScope";
import { continuityDocuments } from "@tearleads/app-domain/document-types/continuity/seedDocuments";
import { seedLocalId } from "@tearleads/app-domain/providers/seed/seedAccount";
import { deriveStableDocumentId } from "@tearleads/client-sdk";
import { createTestExecSql } from "@tearleads/test-utils";
import { createHeadlessApiClient } from "../../../test/helpers/headlessApiClient";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import { createTestSeedAccounts } from "../../../test/helpers/seedAccountClients";
import { runBrowserContinuitySeed } from "./browserSeedExecution";
import { createSeedRunTraceEmitter } from "./seedRunTrace";
import {
  createSyntheticContinuityReader,
  syntheticContinuitySpec,
} from "./syntheticContinuity.testUtils";

afterEach(resetMockServer, MOCK_SERVER_RESET_TIMEOUT_MS);

/** Two Family members; Elena adds to both notes, Marco to one. */
function rosterSpec() {
  return {
    ...syntheticContinuitySpec(),
    contacts: [
      { fields: { firstName: "Elena", lastName: "Vance" }, id: "elena" },
      { fields: { firstName: "Marco", lastName: "Reyes" }, id: "marco" },
    ],
    folders: [
      {
        grants: [{ access: "write", group: "Family" }],
        name: "Family",
        notes: [
          {
            additions: [
              { author: "elena", text: "Elena: bring the tent." },
              { author: "marco", text: "Marco: book the site." },
            ],
            text: "Family Plan\nGrocery list and weekend schedule.",
          },
          {
            additions: [{ author: "elena", text: "Elena: pack the stove." }],
            text: "Camping\nWhat to pack.",
          },
        ],
      },
    ],
    groups: [{ members: ["elena", "marco"], name: "Family" }],
  };
}

test("runBrowserContinuitySeed with roster accounts admits the members and makes their additions once", async () => {
  useTestApiAppHandlers();
  const ownerDb = await createTestExecSql("continuity-roster-owner");
  const owner = await createHeadlessApiClient(
    ownerDb.execSql,
    "continuity-roster-owner",
  );
  const signal = new AbortController().signal;
  const assetReader = createSyntheticContinuityReader(rosterSpec());
  try {
    const { accounts, opened } = createTestSeedAccounts(signal);
    const traceLines: string[] = [];
    const first = await runBrowserContinuitySeed({
      assetReader,
      continuityAssetsUrl: "/continuity",
      rosterAccounts: accounts,
      sdk: owner,
      signal,
      trace: createSeedRunTraceEmitter({
        emit: (line) => traceLines.push(line),
        kind: "continuity",
        runId: 1,
      }),
    });

    expect(first.details).toContain(
      "Added 2 roster members with derived accounts.",
    );
    expect(first.details).toContain("Granted 1 group folder access.");
    expect(first.details).toContain(
      "Members made 3 additions to shared notes and files.",
    );
    expect(traceLines).toContain(
      "seed run=1 kind=continuity phase=roster-done",
    );
    const rosterDone = traceLines.indexOf(
      "seed run=1 kind=continuity phase=roster-done",
    );
    const grantsDone = traceLines.indexOf(
      "seed run=1 kind=continuity phase=folder-grants-done",
    );
    const rootDocsDone = traceLines.indexOf(
      "seed run=1 kind=continuity phase=root-documents-done",
    );
    const foldersDone = traceLines.indexOf(
      "seed run=1 kind=continuity phase=folders-done",
    );
    expect(rosterDone).toBeGreaterThan(-1);
    expect(grantsDone).toBeGreaterThan(rosterDone);
    expect(rootDocsDone).toBeGreaterThan(grantsDone);
    expect(foldersDone).toBeGreaterThan(rootDocsDone);
    expect(
      traceLines.some((line) => line.endsWith(" members=2 additions=3")),
    ).toBe(true);
    // Registering a member reads, creates, then reads the account again; one
    // more session then makes the member's identity link and every addition,
    // so Elena's second addition opens nothing new.
    expect(opened).toHaveLength(2 * 4);

    const rerun = createTestSeedAccounts(signal);
    const second = await runBrowserContinuitySeed({
      assetReader,
      continuityAssetsUrl: "/continuity",
      rosterAccounts: rerun.accounts,
      sdk: owner,
      signal,
    });
    expect(second.details).toContain(
      "Members' additions were already in place.",
    );
    expect(second.details.some((line) => line.startsWith("Granted "))).toBe(
      false,
    );
  } finally {
    owner.dispose();
    ownerDb.close();
  }
}, 120_000);

function mixedGrantSpec() {
  const base = rosterSpec();
  return {
    ...base,
    folders: [
      {
        ...base.folders[0],
        folders: [
          {
            name: "Health",
            notes: [{ text: "Health Log\nInherited grant child." }],
          },
        ],
      },
      {
        name: "Work",
        notes: [{ text: "Work Notes\nPrivate folder." }],
        folders: [
          {
            name: "Studio",
            notes: [{ text: "Studio Plan\nPrivate child." }],
          },
        ],
      },
    ],
  };
}

async function firstContinuityDocumentId(
  owner: Awaited<ReturnType<typeof createHeadlessApiClient>>,
  assetReader: ReturnType<typeof createSyntheticContinuityReader>,
): Promise<string> {
  const assets = await loadContinuityAssetsFromReader(assetReader);
  const firstDocument = continuityDocuments(assets.spec)[0];
  const rootId = owner.runtime.input().auth.rootContainerId;
  const signingPrivateKey = owner.identity.signingKeyPair?.signingPrivateKey;
  if (!firstDocument || !rootId || !signingPrivateKey) {
    throw new Error("Missing first document or owner identity.");
  }
  return deriveStableDocumentId(
    seedLocalId(
      signingPrivateKey,
      rootId,
      assets.datasetSha256,
      firstDocument.key,
    ),
  );
}

test.each([
  ["peer + roster", true],
  ["peer only", false],
] as const)(
  "runBrowserContinuitySeed (%s) provisions identities and only granted folders before the first document or blob",
  async (_label, withRoster) => {
    useTestApiAppHandlers();
    const ownerDb = await createTestExecSql(
      `continuity-grants-first-owner-${String(withRoster)}`,
    );
    const peerDb = await createTestExecSql(
      `continuity-grants-first-peer-${String(withRoster)}`,
    );
    const owner = await createHeadlessApiClient(
      ownerDb.execSql,
      `continuity-grants-first-owner-${String(withRoster)}`,
    );
    const peer = await createHeadlessApiClient(
      peerDb.execSql,
      `continuity-grants-first-peer-${String(withRoster)}`,
    );
    const signal = new AbortController().signal;
    const assetReader = createSyntheticContinuityReader(mixedGrantSpec());
    const originalFetch = globalThis.fetch;
    let blockedFirstDocument = false;
    let blobRequests = 0;

    try {
      const peerUserId = peer.session.userId;
      if (!peerUserId) throw new Error("Peer registration did not finish");
      await owner.userIdentities.verifyLink(
        await peer.userIdentities.createLink("http://localhost:3000"),
      );
      const firstDocId = await firstContinuityDocumentId(owner, assetReader);
      const { accounts } = createTestSeedAccounts(signal);
      const traceLines: string[] = [];

      globalThis.fetch = (async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const path = new URL(url).pathname;
        if (path.startsWith("/blobs/")) {
          blobRequests += 1;
        }
        const method = (
          init?.method ?? (input instanceof Request ? input.method : "GET")
        ).toUpperCase();
        if (method === "POST" && path === "/documents") {
          const body =
            typeof init?.body === "string"
              ? init.body
              : input instanceof Request
                ? await input.clone().text()
                : "";
          if (body.includes(firstDocId)) {
            blockedFirstDocument = true;
            return new Response("blocked first continuity document", {
              status: 503,
            });
          }
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      await expect(
        runBrowserContinuitySeed({
          assetReader,
          continuityAssetsUrl: "/continuity",
          rosterAccounts: withRoster ? accounts : null,
          sdk: owner,
          shareFoldersWithUserId: peerUserId,
          signal,
          trace: createSeedRunTraceEmitter({
            emit: (line) => traceLines.push(line),
            kind: "continuity",
            runId: 1,
          }),
        }),
      ).rejects.toThrow();
      globalThis.fetch = originalFetch;

      expect(blockedFirstDocument).toBe(true);
      expect(blobRequests).toBe(0);

      const peerAdmitted = traceLines.indexOf(
        "seed run=1 kind=continuity phase=peer-admitted",
      );
      const grantsDone = traceLines.indexOf(
        "seed run=1 kind=continuity phase=folder-grants-done",
      );
      expect(peerAdmitted).toBeGreaterThan(-1);
      expect(grantsDone).toBeGreaterThan(peerAdmitted);
      expect(traceLines).not.toContain(
        "seed run=1 kind=continuity phase=root-documents-done",
      );
      if (withRoster) {
        const rosterDone = traceLines.indexOf(
          "seed run=1 kind=continuity phase=roster-done",
        );
        expect(rosterDone).toBeGreaterThan(peerAdmitted);
        expect(grantsDone).toBeGreaterThan(rosterDone);
      }

      const tree = await openReadyContainerTree(
        owner,
        captureContinuityScope(owner),
      );
      const rootId = owner.runtime.input().auth.rootContainerId;
      const nodes = tree.getSnapshot().nodes;
      const rootDatasetFolders = nodes.filter(
        (node) => node.parentId === rootId && !node.systemSlot,
      );
      expect(rootDatasetFolders.map((node) => node.name)).toEqual(["Family"]);
      const familyNode = rootDatasetFolders[0];
      if (!familyNode) throw new Error("Missing Family folder.");
      expect(nodes.filter((node) => node.parentId === familyNode.id)).toEqual(
        [],
      );

      const familyInfo = await owner.containerContents.loadContainerInfo({
        containerId: familyNode.id,
        remoteInfoMode: "always",
      });
      expect(
        familyInfo.remoteInfo?.grants.some(
          (grant) =>
            grant.subjectType === "user" &&
            grant.subjectId === peerUserId &&
            grant.accessLevel === "write",
        ),
      ).toBe(true);

      if (withRoster) {
        const orgState = await owner.organizations.loadDirectoryAndGroups();
        const familyGroup = orgState?.groups.find(
          (group) => group.name === "Family",
        );
        expect(familyGroup).toBeDefined();
        const groupMembers = await owner.organizations.loadGroupMembers(
          familyGroup?.groupId ?? "",
        );
        expect(groupMembers?.members).toHaveLength(2);
        const groupContainers = await owner.organizations.loadGroupContainers(
          familyGroup?.groupId ?? "",
        );
        expect(
          groupContainers?.containers.some(
            (container) =>
              container.containerId === familyNode.id &&
              container.accessLevel === "write",
          ),
        ).toBe(true);
      }
    } finally {
      globalThis.fetch = originalFetch;
      owner.dispose();
      peer.dispose();
      ownerDb.close();
      peerDb.close();
    }
  },
  120_000,
);
