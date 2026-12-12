import type { SecurityIncidentObjectKind } from "@tearleads/client-sdk";
import {
  type KeyingVerificationCode,
  KeyingVerificationError,
} from "@tearleads/crypto";
import { deriveSeedUuid, resolveSeedAccount } from "./seedAccount";
import {
  type SeedProgressCallback,
  type SeedSession,
  throwIfSeedAborted,
} from "./seedSession";
import {
  ensureRemoteNote,
  ensureSeedFolder,
  waitForSyncIdle,
} from "./seedSyncRefusalsRemote";

export const DISASTER_RECOVERY_NAMESPACE = "tearleads.disaster-recovery";
const DISASTER_RECOVERY_FOLDER_NAME = "Disaster Recovery";

/** What a seeded incident is recorded against. */
type IncidentTarget =
  /** A note this seed writes, by its key. */
  | { readonly kind: "note"; readonly key: string }
  /** The seed's Disaster Recovery folder. */
  | { readonly kind: "folder" }
  /** The account's personal organization, as its policy principal. */
  | { readonly kind: "organization" };

/**
 * One incident as the chaos-monkey scenario named in `scenario` records it:
 * the same code, operation, and kind of object, recorded through the SDK's
 * own ledger so it is coalesced, retained, and announced like a real one.
 */
interface IncidentFixture {
  readonly code: KeyingVerificationCode;
  readonly label: string;
  readonly operation: string;
  readonly scenario: string;
  readonly target: IncidentTarget;
}

interface NoteFixture {
  readonly body: string;
  readonly key: string;
  readonly title: string;
}

const NOTE_FIXTURES: ReadonlyArray<NoteFixture> = [
  {
    body: "Its folder's revocation was undone by a server restore, so this device refuses the older access state the server now serves.",
    key: "restored-revocation",
    title: "Rollback: Restored Revocation",
  },
  {
    body: "A fresh install revoked access again after a restore, so the server showed this device a second, different history at a point it had verified.",
    key: "reapplied-revocation",
    title: "Equivocation: Re-Applied Revocation",
  },
  {
    body: "A committed update's ciphertext was rewritten in the server's database, so this device refused it as malformed.",
    key: "tampered-update",
    title: "Malformed Data: Tampered Update",
  },
];

const INCIDENT_FIXTURES: ReadonlyArray<IncidentFixture> = [
  {
    code: "rollback",
    label: "Rollback: Restored Revocation",
    operation: "document.sync",
    scenario: "restoreRevocation",
    target: { key: "restored-revocation", kind: "note" },
  },
  {
    code: "equivocation",
    label: "Equivocation: Re-Applied Revocation",
    operation: "document.sync",
    scenario: "restoreRevocation",
    target: { key: "reapplied-revocation", kind: "note" },
  },
  {
    code: "invalid_shape",
    label: "Malformed Data: Tampered Update",
    operation: "document.sync",
    scenario: "rowTampering",
    target: { key: "tampered-update", kind: "note" },
  },
  {
    code: "hash_mismatch",
    label: "this folder",
    operation: "container.destination.verify",
    scenario: "rowTampering",
    target: { kind: "folder" },
  },
  {
    code: "rollback",
    label: "your organization's policy",
    operation: "principal.policy.recover",
    scenario: "restoreRevocation",
    target: { kind: "organization" },
  },
];

/** Account, folder, notes, sync, and incidents. */
const DISASTER_RECOVERY_STEPS = 5;

export function buildDisasterRecoveryGuideText(): string {
  return [
    "Disaster Recovery Guide",
    "",
    "This folder was seeded to show how the app surfaces disaster recovery",
    "states. The seed recorded these security incidents in this device's",
    "local ledger, as the chaos-monkey scenarios record them:",
    "",
    ...INCIDENT_FIXTURES.map(
      (fixture) =>
        `- ${fixture.label}: ${fixture.code} ${fixture.operation} (${fixture.scenario})`,
    ),
    "",
    "Open System Monitor > Security to see them and how to recover.",
    "Incidents stay in the ledger until this device's local database is",
    "purged; seeding again raises their counts.",
  ].join("\n");
}

export interface SeedDisasterRecoveryInput {
  readonly onProgress?: SeedProgressCallback | undefined;
}

export interface SeedDisasterRecoveryResult {
  /** Notes in the Disaster Recovery folder, including its guide. */
  readonly documents: number;
  readonly folderId: string;
  readonly incidents: number;
}

function incidentObject(
  target: IncidentTarget,
  ids: {
    readonly folderId: string;
    readonly noteIds: ReadonlyMap<string, string>;
    readonly organizationId: string;
  },
): {
  readonly objectId: string;
  readonly objectKind: SecurityIncidentObjectKind;
} {
  switch (target.kind) {
    case "note": {
      const documentId = ids.noteIds.get(target.key);
      if (!documentId) {
        throw new Error(`Missing Disaster Recovery note ${target.key}.`);
      }
      return { objectId: documentId, objectKind: "document" };
    }
    case "folder":
      return { objectId: ids.folderId, objectKind: "container" };
    case "organization":
      return { objectId: ids.organizationId, objectKind: "principal" };
  }
}

/** The account a seed writes under: its root, organization, and signing key. */
type SeedAccount = Awaited<ReturnType<typeof resolveSeedAccount>>;

/** Writes the guide and fixture notes, returning each note's document ID by key. */
async function seedDisasterRecoveryNotes(
  session: SeedSession,
  account: SeedAccount,
  folderId: string,
): Promise<ReadonlyMap<string, string>> {
  const notes = [
    { key: "guide", text: buildDisasterRecoveryGuideText() },
    ...NOTE_FIXTURES.map((note) => ({
      key: note.key,
      text: `${note.title}\n\n${note.body}`,
    })),
  ];
  const noteIds = new Map<string, string>();
  for (const note of notes) {
    const { documentId } = await session.tracer.span(
      `seed Disaster Recovery note ${note.key}`,
      () =>
        ensureRemoteNote(session, {
          containerId: folderId,
          key: note.key,
          namespace: DISASTER_RECOVERY_NAMESPACE,
          rootId: account.rootId,
          signingPrivateKey: account.signingPrivateKey,
          text: note.text,
        }),
    );
    noteIds.set(note.key, documentId);
  }
  return noteIds;
}

/** Records every incident fixture through the SDK's ledger. */
async function recordDisasterRecoveryIncidents(
  session: SeedSession,
  ids: Parameters<typeof incidentObject>[1],
): Promise<void> {
  for (const fixture of INCIDENT_FIXTURES) {
    throwIfSeedAborted(session.signal);
    const status = await session.sdk.securityIncidents.record(
      new KeyingVerificationError(
        fixture.code,
        `Seeded ${fixture.code} incident for ${fixture.operation}`,
      ),
      {
        ...incidentObject(fixture.target, ids),
        operation: fixture.operation,
        organizationId: ids.organizationId,
      },
    );
    // Only a recorded incident is in the ledger; a buffered one may never be.
    if (status !== "recorded") {
      throw new Error(
        `Could not record the ${fixture.code} ${fixture.operation} incident (${status}).`,
      );
    }
  }
}

/**
 * Seeds a synced Disaster Recovery folder with a guide and one note per
 * document incident, then records the incidents the restore and tampering
 * scenarios produce against those notes, the folder, and the organization.
 */
export async function seedDisasterRecovery(
  session: SeedSession,
  input: SeedDisasterRecoveryInput = {},
): Promise<SeedDisasterRecoveryResult> {
  const { onProgress } = input;
  const total = DISASTER_RECOVERY_STEPS;
  onProgress?.({ completed: 0, step: "Loading account folders", total });
  const account = await resolveSeedAccount(
    session,
    undefined,
    "seed-disaster-recovery",
  );

  const folderId = deriveSeedUuid(
    account.signingPrivateKey,
    DISASTER_RECOVERY_NAMESPACE,
    `${account.rootId}/folder/disaster-recovery`,
  );
  onProgress?.({
    completed: 1,
    step: "Creating Disaster Recovery folder",
    total,
  });
  await session.tracer.span("seed Disaster Recovery folder", () =>
    ensureSeedFolder(session, {
      defaultParentId: account.rootId,
      folderId,
      name: DISASTER_RECOVERY_FOLDER_NAME,
    }),
  );

  onProgress?.({
    completed: 2,
    step: "Seeding Disaster Recovery notes",
    total,
  });
  const noteIds = await seedDisasterRecoveryNotes(session, account, folderId);

  onProgress?.({
    completed: 3,
    step: "Syncing Disaster Recovery notes",
    total,
  });
  await waitForSyncIdle(session, "Disaster Recovery notes");

  onProgress?.({ completed: 4, step: "Recording security incidents", total });
  await recordDisasterRecoveryIncidents(session, {
    folderId,
    noteIds,
    organizationId: account.organizationId,
  });

  onProgress?.({
    completed: total,
    step: "Disaster recovery fixtures ready",
    total,
  });
  return {
    documents: noteIds.size,
    folderId,
    incidents: INCIDENT_FIXTURES.length,
  };
}
