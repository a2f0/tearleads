import { expect } from "bun:test";
import { type DatabaseTransaction, db } from "@tearleads/api-shared/postgres";
import { runDocumentLinkSetMutationWorkflow } from "../../../src/workflows/documents/mutations/mutateDocumentLinkSet";
import { currentDocumentLinkRows } from "../documents/currentDocumentLinks";
import { buildDocumentLinkRequest } from "../documents/documentLinkMutation";
import { createChildContainer } from "../keyingWriterProjectionChild";
import { createDocument } from "../keyingWriterProjectionKit";
import {
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../postgresConcurrency";
import {
  createProfileRaceBaseFixture,
  expectBindRejectedBehindDocumentMutation,
  type ProfileContainerStamper,
  type ProfileRaceIds,
  type ProfileRaceTarget,
  registerProfileRacePair,
  settle,
} from "./profilePurgeRace";

async function createProfileUnlinkRaceFixture(
  stampRoot: ProfileContainerStamper,
) {
  const { organizationId, owner, root } =
    await createProfileRaceBaseFixture(stampRoot);
  const secondContainer = await createChildContainer({
    parent: root,
    signer: owner,
  });
  const profile = await createDocument({ owner, root });
  const linkRequest = await buildDocumentLinkRequest({
    child: secondContainer,
    createdDocument: profile,
    owner,
    root,
  });
  return { linkRequest, organizationId, owner, profile, secondContainer };
}

type ProfileUnlinkRaceFixture = Awaited<
  ReturnType<typeof createProfileUnlinkRaceFixture>
>;

function runLink(fixture: ProfileUnlinkRaceFixture) {
  return runDocumentLinkSetMutationWorkflow(db, {
    documentId: fixture.profile.id,
    eventType: "document.link",
    fingerprint: fixture.owner.fingerprint,
    request: fixture.linkRequest,
    userId: fixture.owner.userId,
  });
}

async function loadUnlinkRaceState(
  fixture: ProfileUnlinkRaceFixture,
  target: ProfileRaceTarget,
) {
  const links = await currentDocumentLinkRows(fixture.profile.id);
  return {
    linkedContainerIds: links.map((link) => link.containerId).sort(),
    profileDocumentId: await target.readProfileDocumentId(fixture),
  };
}

async function expectLinkRejectedBehindBinding(
  fixture: ProfileUnlinkRaceFixture,
  input: {
    readonly expectedMessage: string;
    readonly lockBindingRow: (tx: DatabaseTransaction) => Promise<unknown>;
    readonly queryFragment: string;
    readonly target: ProfileRaceTarget;
  },
): Promise<void> {
  const bindingRowLock = await holdPostgresLock(async (tx) => {
    await input.lockBindingRow(tx);
  });

  const bind = input.target.runBind(fixture);
  let link: ReturnType<typeof runLink> | undefined;
  let synchronizationError: unknown;
  try {
    await waitForPostgresLockWait({
      blockerPid: bindingRowLock.backendPid,
      queryFragment: input.queryFragment,
    });
    link = runLink(fixture);
    await waitForPostgresLockWait({
      blockerPid: bindingRowLock.backendPid,
      queryFragment: "organization_read_model_heads",
    });
  } catch (error) {
    synchronizationError = error;
  } finally {
    await bindingRowLock.release();
  }
  const linkResult = await settle(link ?? Promise.reject(synchronizationError));
  await bind;
  if (synchronizationError) {
    throw synchronizationError;
  }
  expect(linkResult).toMatchObject({
    error: { message: input.expectedMessage, status: 409 },
    kind: "rejected",
  });
  expect(await loadUnlinkRaceState(fixture, input.target)).toEqual({
    linkedContainerIds: [fixture.owner.rootContainerId],
    profileDocumentId: fixture.profile.id,
  });
}

/**
 * Registers the twin Postgres concurrency tests proving a profile binding and
 * a link that moves the bound document out of its system container serialize
 * on the organization read-model head.
 */
export function defineProfileUnlinkRaceTests(spec: {
  readonly bindBehindLinkTestName: string;
  readonly expectedMessage: string;
  readonly linkBehindBindTestName: string;
  readonly lockBindingRow: (
    tx: DatabaseTransaction,
    fixture: ProfileRaceIds,
  ) => Promise<unknown>;
  readonly queryFragment: string;
  readonly target: ProfileRaceTarget;
}): void {
  registerProfileRacePair(
    () => createProfileUnlinkRaceFixture(spec.target.stampRoot),
    [
      {
        name: spec.linkBehindBindTestName,
        run: (fixture) =>
          expectLinkRejectedBehindBinding(fixture, {
            expectedMessage: spec.expectedMessage,
            lockBindingRow: (tx) => spec.lockBindingRow(tx, fixture),
            queryFragment: spec.queryFragment,
            target: spec.target,
          }),
      },
      {
        name: spec.bindBehindLinkTestName,
        run: async (fixture) => {
          const linkResult = await expectBindRejectedBehindDocumentMutation(
            fixture.profile.id,
            () => runLink(fixture),
            () => spec.target.runBind(fixture),
          );
          expect(linkResult.response.id).toBe(fixture.profile.id);
          expect(await loadUnlinkRaceState(fixture, spec.target)).toEqual({
            linkedContainerIds: [
              fixture.owner.rootContainerId,
              fixture.secondContainer.containerId,
            ].sort(),
            profileDocumentId: null,
          });
        },
      },
    ],
  );
}
