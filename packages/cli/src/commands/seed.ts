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
 * Seeds the roster when `members` is given, then the dataset's folders, with
 * the members' grants and additions when there is a roster.
 */
async function seedMembersAndFolders(
  run: SeedRun<CliSession>,
  spec: ContinuitySpec,
  members: SeedAccountHost | null,
) {
  const { session, signingPrivateKey } = run;
  const roster = members
    ? await session.tracer.span("seed roster", () =>
        seedRoster(session, {
          accounts: members,
          groups: continuityGroups(spec),
          signingPrivateKey,
        }),
      )
    : null;
  const folders = await session.tracer.span("seed folders", () =>
    seedFolders(
      run,
      continuityFolders(spec),
      members && {
        accounts: members,
        memberRecoveryKey: (contactId) =>
          memberRecoveryKey(signingPrivateKey, contactId),
      },
    ),
  );
  return { folders, roster };
}

/**
 * Runs `--roster` after the documents synced, each member signed in once for
 * both their identity link and their additions; without it, only the folders.
 */
function seedRequestedRosterAndFolders(
  input: CommandInput,
  run: SeedRun<CliSession>,
  spec: ContinuitySpec,
) {
  if (!input.roster) return seedMembersAndFolders(run, spec, null);
  const accounts = cliSeedAccounts({
    agreeToLegalTerms: legalTermsAgreement(input),
    apiBaseUrl: apiBaseUrl(input),
    tracer: run.session.tracer,
  });
  return withPooledSeedSessions(accounts, (members) =>
    seedMembersAndFolders(run, spec, members),
  );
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
      const documents = continuityDocuments(spec);
      assertCurrent();
      const contactsId = await ensureContactsContainer(sdk);
      const run = createSeedRun(session, {
        rootId,
        signingPrivateKey,
        datasetSha256,
        readAttachment,
        folders: new Set([...folders.map((node) => node.id), contactsId]),
      });
      let purged = 0;
      for (const document of documents) {
        const containerId = document.kind === "contact" ? contactsId : rootId;
        const seeded = await seedContinuityDocument(run, document, containerId);
        if (seeded === "purged") purged++;
      }
      assertCurrent();
      session.assertNoFailures();
      const { folders: seededFolders, roster } =
        await seedRequestedRosterAndFolders(input, run, spec);
      assertCurrent();
      session.assertNoFailures();
      return {
        synced: documents.length - purged,
        purged,
        roster,
        folders: seededFolders,
      };
    },
    {
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      automaticSessionRenewal: false,
    },
  );
  reportSeed(input, count);
}
