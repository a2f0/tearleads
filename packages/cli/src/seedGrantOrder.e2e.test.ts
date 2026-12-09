import { afterAll, beforeAll, expect, test } from "bun:test";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import {
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  type ContinuityFolder,
  continuityDocuments,
  continuityFolders,
  continuityGroups,
} from "@tearleads/app-domain/continuity";
import { loadContinuityAssets } from "@tearleads/app-domain/continuity/node";
import {
  createSeedRun,
  memberRecoveryKey,
  resolveSeedAccount,
  seedFolderGrants,
  seedFolders,
  seedLocalId,
  seedRoster,
  withPooledSeedSessions,
} from "@tearleads/app-domain/seed";
import {
  deriveStableDocumentId,
  getOrCreateDomainSyncCoordinator,
  LEGAL_TERMS_VERSION,
  type Tearleads,
} from "@tearleads/client-sdk";
import { runCli } from "./cli";
import { serveCliTestApi, testContext } from "./cli.testUtils";
import { loadFolderTree } from "./folderTree";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";
import { cliSeedAccounts } from "./seedAccounts";
import { childFolder, readFolderDocuments } from "./seedFolders.testUtils";
import { type CliSession, withSession } from "./session";

let apiBaseUrl = "";
let server: ReturnType<typeof serveCliTestApi> | null = null;
let blockDocumentId: string | null = null;
let blockedDocumentAttempt = false;
let blobRequests = 0;

beforeAll(async () => {
  await initializeApiDatabase();
  server = serveCliTestApi(async (request) => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/blobs/")) {
      blobRequests += 1;
    }
    if (
      blockDocumentId !== null &&
      request.method === "POST" &&
      path === "/documents"
    ) {
      const bodyText = await request.clone().text();
      if (bodyText.includes(blockDocumentId)) {
        blockedDocumentAttempt = true;
        return new Response("blocked first continuity document", {
          status: 503,
        });
      }
    }
    return routeApp.fetch(request);
  });
  apiBaseUrl = server.url.origin;
});

afterAll(() => {
  server?.stop(true);
});

function asOwner<T>(
  recoveryKey: string,
  work: (session: CliSession) => Promise<T>,
) {
  return withSession(
    {
      apiBaseUrl,
      recoveryKey,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      automaticSessionRenewal: false,
    },
    work,
  );
}

async function groupAccess(sdk: Tearleads, name: string, folderId: string) {
  const state = await sdk.organizations.loadDirectoryAndGroups();
  const group = state?.groups.find((candidate) => candidate.name === name);
  expect(group).toBeDefined();
  const containers = await sdk.organizations.loadGroupContainers(
    group?.groupId ?? "",
  );
  return containers?.containers
    .filter(({ containerId }) => containerId === folderId)
    .map(({ accessLevel }) => accessLevel);
}

function syncIdle(sdk: Tearleads) {
  return getOrCreateDomainSyncCoordinator(
    sdk.runtime.input().state.domainScope,
  ).waitForIdle({ timeoutMs: 30_000 });
}

function hasGrantsInSubtree(folder: ContinuityFolder): boolean {
  return folder.grants.length > 0 || folder.folders.some(hasGrantsInSubtree);
}

function collectUngrantedFolderNames(
  folders: readonly ContinuityFolder[],
): string[] {
  const names: string[] = [];
  for (const folder of folders) {
    if (!hasGrantsInSubtree(folder)) {
      names.push(folder.name);
      continue;
    }
    names.push(...collectUngrantedFolderNames(folder.folders));
  }
  return names;
}

test("seed --roster provisions roster and only granted folders before the first document or blob", async () => {
  const { spec, datasetSha256 } = await loadContinuityAssets();
  const firstDocument = continuityDocuments(spec)[0];
  const datasetFolders = continuityFolders(spec);
  const expectedRootGrantedFolders = datasetFolders
    .filter(hasGrantsInSubtree)
    .map((folder) => folder.name)
    .sort();
  const ungrantedFolderNames = collectUngrantedFolderNames(datasetFolders);
  const [familyGroup] = continuityGroups(spec);
  if (
    !firstDocument ||
    !familyGroup ||
    expectedRootGrantedFolders.length === 0 ||
    ungrantedFolderNames.length === 0
  ) {
    throw new Error(
      "The pinned dataset needs documents, a group, granted folders, and ungranted folders.",
    );
  }

  const { seedPhrase } = await registerCliTestAccount(apiBaseUrl);
  const firstDocumentId = await asOwner(seedPhrase, async (session) => {
    const { rootId, signingPrivateKey } = await resolveSeedAccount(
      session,
      undefined,
    );
    return deriveStableDocumentId(
      seedLocalId(signingPrivateKey, rootId, datasetSha256, firstDocument.key),
    );
  });

  const { context, output } = testContext({
    apiBaseUrl,
    recoveryKey: seedPhrase,
  });
  blockDocumentId = firstDocumentId;
  blockedDocumentAttempt = false;
  blobRequests = 0;
  try {
    expect(
      await runCli(
        [
          "seed",
          "--env",
          "staging",
          "--key-stdin",
          "--roster",
          "--accept-terms",
          "--trace",
        ],
        context,
      ),
    ).toBe(1);
  } finally {
    blockDocumentId = null;
  }

  expect(blockedDocumentAttempt).toBe(true);
  expect(blobRequests).toBe(0);

  const trace = output.stderr.join("\n");
  const rosterDoneIndex = trace.indexOf("seed roster done in ");
  const grantsDoneIndex = trace.indexOf("seed folder grants done in ");
  const firstDocumentStartIndex = trace.indexOf(`seed ${firstDocument.key}`);
  expect(rosterDoneIndex).toBeGreaterThan(-1);
  expect(grantsDoneIndex).toBeGreaterThan(rosterDoneIndex);
  expect(firstDocumentStartIndex).toBeGreaterThan(grantsDoneIndex);
  for (const name of expectedRootGrantedFolders) {
    expect(trace).toContain(`share ${name} done in `);
  }
  for (const name of ungrantedFolderNames) {
    expect(trace).not.toContain(`folder ${name}`);
  }

  await asOwner(seedPhrase, async (session) => {
    const { sdk, userId } = session;
    const state = await sdk.organizations.loadDirectoryAndGroups();
    if (!state) throw new Error("Missing organization directory.");
    const members = state.directory.users.filter(
      (user) => user.userId !== userId,
    );
    expect(members).toHaveLength(familyGroup.members.length);
    for (const member of members) {
      expect(member.status).toBe("active");
      expect(member.profileDocumentId).not.toBeNull();
    }
    const group = state.groups.find((item) => item.name === familyGroup.name);
    expect(group).toBeDefined();
    const groupMembers = await sdk.organizations.loadGroupMembers(
      group?.groupId ?? "",
    );
    expect(groupMembers?.members.map((member) => member.userId).sort()).toEqual(
      members.map((member) => member.userId).sort(),
    );

    const { nodes } = await loadFolderTree(session);
    const rootId = sdk.runtime.input().auth.rootContainerId;
    if (!rootId) throw new Error("Missing personal root.");
    const datasetRootFolders = nodes.filter(
      (node) => node.parentId === rootId && !node.systemSlot,
    );
    expect(datasetRootFolders.map((node) => node.name).sort()).toEqual(
      expectedRootGrantedFolders,
    );
    for (const folder of datasetRootFolders) {
      expect(await groupAccess(sdk, familyGroup.name, folder.id)).toEqual([
        "write",
      ]);
      // No nested ungranted folders or documents exist yet.
      expect(nodes.filter((node) => node.parentId === folder.id)).toEqual([]);
      expect(await readFolderDocuments(sdk, folder.id)).toEqual([]);
    }
  });
}, 180_000);

test("seedFolderGrants creates only granted branches, skips moved folders, and hands off cleanly to seedFolders", async () => {
  const { spec, datasetSha256, readAttachment } = await loadContinuityAssets();
  const [familyGroup] = continuityGroups(spec);
  if (!familyGroup) throw new Error("Missing Family group.");
  const firstAuthor = familyGroup.members[0]?.contactId;
  if (!firstAuthor) throw new Error("Missing Family member.");

  const syntheticFolders: readonly ContinuityFolder[] = [
    {
      name: "Shared Root",
      grants: [{ group: familyGroup.name, access: "write" }],
      notes: [
        {
          document: {
            key: "synthetic/shared-note",
            kind: "note",
            text: "Owner line",
            attachments: [],
          },
          additions: [{ author: firstAuthor, text: "Member line" }],
        },
      ],
      files: [],
      calendars: [],
      folders: [
        {
          name: "Inherited Child",
          grants: [],
          notes: [],
          files: [],
          calendars: [],
          folders: [],
        },
      ],
    },
    {
      name: "Nested Parent",
      grants: [],
      notes: [],
      files: [],
      calendars: [],
      folders: [
        {
          name: "Nested Granted",
          grants: [{ group: familyGroup.name, access: "read" }],
          notes: [],
          files: [],
          calendars: [],
          folders: [],
        },
        {
          name: "Nested Ungranted",
          grants: [],
          notes: [],
          files: [],
          calendars: [],
          folders: [],
        },
      ],
    },
    {
      name: "Private Only",
      grants: [],
      notes: [],
      files: [],
      calendars: [],
      folders: [],
    },
  ];

  const { seedPhrase } = await registerCliTestAccount(apiBaseUrl);

  await asOwner(seedPhrase, async (session) => {
    const account = await resolveSeedAccount(session, undefined);
    const { signingPrivateKey } = account;
    const accounts = cliSeedAccounts({
      agreeToLegalTerms: async () => LEGAL_TERMS_VERSION,
      apiBaseUrl,
      tracer: session.tracer,
    });
    await withPooledSeedSessions(accounts, async (members) => {
      await seedRoster(session, {
        accounts: members,
        groups: [familyGroup],
        signingPrivateKey,
      });
      const run = createSeedRun(session, {
        rootId: account.rootId,
        signingPrivateKey,
        datasetSha256,
        readAttachment,
        folders: new Set(account.folders.map(({ id }) => id)),
      });

      const preGranted = await seedFolderGrants(run, syntheticFolders);
      expect(preGranted.grants).toBe(2);
      expect(preGranted.grantedFolderIds.size).toBe(2);

      // Only the granted folders and the ancestor needed for Nested Granted exist.
      const afterGrants = (await loadFolderTree(session)).nodes;
      const rootFoldersAfterGrants = afterGrants.filter(
        (node) => node.parentId === account.rootId && !node.systemSlot,
      );
      expect(rootFoldersAfterGrants.map((node) => node.name).sort()).toEqual([
        "Nested Parent",
        "Shared Root",
      ]);
      const sharedRootId = childFolder(
        afterGrants,
        account.rootId,
        "Shared Root",
      );
      const nestedParentId = childFolder(
        afterGrants,
        account.rootId,
        "Nested Parent",
      );
      expect(
        afterGrants.filter((node) => node.parentId === sharedRootId),
      ).toEqual([]);
      expect(
        afterGrants
          .filter((node) => node.parentId === nestedParentId)
          .map((node) => node.name),
      ).toEqual(["Nested Granted"]);
      const nestedGrantedId = childFolder(
        afterGrants,
        nestedParentId,
        "Nested Granted",
      );
      expect(
        await groupAccess(session.sdk, familyGroup.name, sharedRootId),
      ).toEqual(["write"]);
      expect(
        await groupAccess(session.sdk, familyGroup.name, nestedParentId),
      ).toEqual([]);
      expect(
        await groupAccess(session.sdk, familyGroup.name, nestedGrantedId),
      ).toEqual(["read"]);

      // A second grant pass is idempotent and writes no new grants.
      const rerunGrants = await seedFolderGrants(run, syntheticFolders);
      expect(rerunGrants.grants).toBe(0);
      expect(rerunGrants.grantedFolderIds).toEqual(preGranted.grantedFolderIds);

      // Handing grantedFolderIds to seedFolders finishes the remaining folders,
      // documents, and member additions without double-counting grants.
      const seeded = await seedFolders(
        run,
        syntheticFolders,
        {
          accounts: members,
          memberRecoveryKey: (contactId) =>
            memberRecoveryKey(signingPrivateKey, contactId),
        },
        {},
        { grantedFolderIds: preGranted.grantedFolderIds },
      );
      expect(seeded).toEqual({
        folders: 6,
        notes: 1,
        files: 0,
        calendars: 0,
        grants: 0,
        additions: 1,
        edits: 0,
        moved: 0,
        left: 0,
      });

      // Moving a granted folder out of root causes seedFolderGrants to skip it
      // and seedFolders to count it as left unchanged.
      const tree = session.sdk.containerContents.openTree();
      const archive = await tree.createChild(account.rootId, "Archive");
      if (!archive) throw new Error("Could not create Archive.");
      expect(await syncIdle(session.sdk)).toBe(true);
      expect(
        (await tree.moveContainer(sharedRootId, archive.id))?.parentId,
      ).toBe(archive.id);
      expect(await syncIdle(session.sdk)).toBe(true);

      const movedGrants = await seedFolderGrants(run, syntheticFolders);
      expect(movedGrants.grants).toBe(0);
      expect(movedGrants.grantedFolderIds.has(sharedRootId)).toBe(false);
      expect(movedGrants.grantedFolderIds.has(nestedGrantedId)).toBe(true);

      const afterMove = await seedFolders(
        run,
        syntheticFolders,
        {
          accounts: members,
          memberRecoveryKey: (contactId) =>
            memberRecoveryKey(signingPrivateKey, contactId),
        },
        {},
        { grantedFolderIds: movedGrants.grantedFolderIds },
      );
      expect(afterMove.left).toBe(1);
      expect(afterMove.grants).toBe(0);
    });
  });
}, 180_000);
