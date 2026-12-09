import {
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  captureContinuityScope,
  continuityDocuments,
  continuityFolders,
  continuityGroups,
  ensureContactsContainer,
} from "@tearleads/app-domain/continuity";
import { loadContinuityAssets } from "@tearleads/app-domain/continuity/node";
import {
  createSeedRun,
  memberRecoveryKey,
  resolveSeedAccount,
  type SeedAccountHost,
  type SeededFolders,
  type SeedRun,
  seedContinuityDocument,
  seedFolderGrants,
  seedFolders,
  seedRoster,
  withPooledSeedSessions,
} from "@tearleads/app-domain/seed";
import type { CommandInput } from "../cliContext";
import { legalTermsAgreement } from "../legalTerms";
import { plural } from "../plural";
import { cliSeedAccounts } from "../seedAccounts";
import type { CliSession } from "../session";
import { apiBaseUrl, apiLabel, withSavedSession } from "./account";

type ContinuitySpec = Awaited<ReturnType<typeof loadContinuityAssets>>["spec"];

/**
 * Seeds the dataset. When `members` is given (`--roster`), member identities,
 * groups, and only the folders that carry group grants are provisioned first,
 * before any Continuity documents or blobs are uploaded; each member signs in
 * once for both their identity link and their later additions.
 */
async function seedDataset(
  run: SeedRun<CliSession>,
  spec: ContinuitySpec,
  members: SeedAccountHost | null,
  assertCurrent: () => void,
) {
  const { session, signingPrivateKey, rootId } = run;
  const { sdk } = session;
  const datasetFolders = continuityFolders(spec);
  const documents = continuityDocuments(spec);

  const roster = members
    ? await session.tracer.span("seed roster", () =>
        seedRoster(session, {
          accounts: members,
          groups: continuityGroups(spec),
          signingPrivateKey,
        }),
      )
    : null;
  const folderGrants = members
    ? await session.tracer.span("seed folder grants", () =>
        seedFolderGrants(run, datasetFolders),
      )
    : null;
  if (members) {
    assertCurrent();
    session.assertNoFailures();
  }

  const contactsId = await ensureContactsContainer(sdk);
  run.folders.add(contactsId);
  let purged = 0;
  for (const document of documents) {
    const containerId = document.kind === "contact" ? contactsId : rootId;
    const seeded = await seedContinuityDocument(run, document, containerId);
    if (seeded === "purged") purged++;
  }
  assertCurrent();
  session.assertNoFailures();

  const seededFolders = await session.tracer.span("seed folders", () =>
    seedFolders(
      run,
      datasetFolders,
      members && {
        accounts: members,
        memberRecoveryKey: (contactId) =>
          memberRecoveryKey(signingPrivateKey, contactId),
      },
      {},
      folderGrants
        ? { grantedFolderIds: folderGrants.grantedFolderIds }
        : undefined,
    ),
  );
  assertCurrent();
  session.assertNoFailures();
  return {
    synced: documents.length - purged,
    purged,
    roster,
    folders: folderGrants
      ? { ...seededFolders, grants: folderGrants.grants + seededFolders.grants }
      : seededFolders,
  };
}

function reportSeed(
  input: CommandInput,
  count: {
    readonly purged: number;
    readonly roster: Awaited<ReturnType<typeof seedRoster>> | null;
    readonly folders: SeededFolders;
    readonly synced: number;
  },
) {
  input.context.stdout(
    `Synced ${count.synced} Continuity documents to your ${apiLabel(input)} account.${count.purged ? ` Skipped ${count.purged} permanently deleted.` : ""}`,
  );
  if (count.roster) {
    input.context.stdout(
      `Seeded ${count.roster.members} roster members in ${plural(count.roster.groups, "group")}.`,
    );
  }
  const {
    folders,
    notes,
    files,
    calendars,
    grants,
    additions,
    edits,
    moved,
    left,
  } = count.folders;
  if (folders) {
    const contents = [
      plural(notes, "note"),
      ...(files ? [plural(files, "file")] : []),
      ...(calendars ? [plural(calendars, "calendar")] : []),
    ];
    if (count.roster) {
      contents.push(
        plural(grants, "new group grant"),
        plural(additions, "new member line"),
        plural(edits, "new member edit"),
      );
    }
    const summary =
      contents.length > 1
        ? `${contents.slice(0, -1).join(", ")}, and ${contents.at(-1)}`
        : (contents[0] ?? "");
    input.context.stdout(
      `Seeded ${plural(folders, "folder")} with ${summary}.`,
    );
  }
  if (moved) {
    input.context.stdout(
      `Skipped member additions for ${plural(moved, "document")} moved out of the seeded folder; only that folder is shared.`,
    );
  }
  if (left) {
    input.context.stdout(
      `Left ${plural(left, "seeded folder")} you moved out of the root unchanged.`,
    );
  }
}

/** Import the pinned screenshot dataset into the signed-in personal root. */
export async function seed(input: CommandInput): Promise<void> {
  const count = await withSavedSession(
    input,
    async (session) => {
      const { sdk } = session;
      const { assertCurrent } = captureContinuityScope(sdk);
      const { rootId, signingPrivateKey, folders } = await resolveSeedAccount(
        session,
        input.organizationId,
      );
      const { spec, datasetSha256, readAttachment } =
        await loadContinuityAssets();
      assertCurrent();
      const run = createSeedRun(session, {
        rootId,
        signingPrivateKey,
        datasetSha256,
        readAttachment,
        folders: new Set(folders.map((node) => node.id)),
      });
      if (!input.roster) return seedDataset(run, spec, null, assertCurrent);
      const accounts = cliSeedAccounts({
        agreeToLegalTerms: legalTermsAgreement(input),
        apiBaseUrl: apiBaseUrl(input),
        tracer: session.tracer,
      });
      return withPooledSeedSessions(accounts, (members) =>
        seedDataset(run, spec, members, assertCurrent),
      );
    },
    {
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      automaticSessionRenewal: false,
    },
  );
  reportSeed(input, count);
}
