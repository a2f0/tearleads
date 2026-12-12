import {
  KeyingVerificationError,
  type VerifiedContainerAccessManifest,
  type VerifiedDocumentLinkSetManifest,
  type VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  assertDocumentCreateSignedBy,
  assertDocumentWriterProjectionConsistent,
  readLinkedContainerIdsFromDocumentManifest,
  readServedDocumentCreate,
  unwrapDocumentContentKeyFromWriterProjection,
} from "../../../data/documents/shared/projection";
import type { ProjectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import { projectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import { persistedDocumentCreateStateFromWriterProjection } from "../../../data/documents/shared/responses";
import type {
  CreateRemoteDocumentResult,
  DocumentCreateApi,
} from "../../../data/documents/shared/types";
import type { DocumentWriterProjectionAuthorization } from "../../../data/keyingProjectionVerification";
import { checkWithHeldBundleRecovery } from "../../../data/keyingProjectionVerification";
import { readAccessManifest } from "../../../data/keyingProjectionVerification/readers";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { DocumentCreateTerminalFailureHandler } from "./createProjectionFetch";

const LABEL = "Document create conflict";

type RemoteDocumentAdoptionInput = {
  readonly apiClient: DocumentCreateApi;
  readonly documentId: string;
  readonly execSql: ExecSql;
  /** The container the pending create targets. */
  readonly expectedContainerId: string;
  readonly expectedOrganizationId: string;
  /** The local user whose pending create the retry is recovering. */
  readonly expectedSignerUserId: string;
  readonly onTerminalSubmitFailure?:
    | DocumentCreateTerminalFailureHandler
    | undefined;
  readonly targetSecretKey: UnwrapSecretKey;
} & ProjectionVerificationOptions;

/** What a document's create signed, and what its head says now. */
interface DocumentCreateScope {
  readonly birthContainerIds: readonly string[];
  readonly birthOrganizationId: string;
  readonly headContainerIds: readonly string[];
  readonly headOrganizationId: string;
  readonly signerUserId: string;
}

/**
 * The served document is the pending create exactly when its create is: signed
 * by this user, in the intended organization, into the container the pending
 * create targets. The link set its head carries now is no part of that.
 * Another honest device may have moved, deleted or linked the document after
 * the create committed, and an honest server serves that head, so requiring
 * the head to link only the target would refuse this device's own document on
 * every retry.
 *
 * A document linked into exactly the target now is still accepted wherever it
 * was born, as it was before the birth was read. Any other document under the
 * id is a foreign collision: another signer, another organization, or a
 * container that is neither where it was born nor where it is.
 */
function assertOwnCreate(
  input: RemoteDocumentAdoptionInput,
  scope: DocumentCreateScope,
): void {
  const isTarget = (containerIds: readonly string[]) =>
    containerIds.length === 1 && containerIds[0] === input.expectedContainerId;
  if (
    (!isTarget(scope.birthContainerIds) && !isTarget(scope.headContainerIds)) ||
    scope.birthOrganizationId !== input.expectedOrganizationId ||
    scope.headOrganizationId !== input.expectedOrganizationId
  ) {
    throw new Error(`${LABEL} belongs to another container or organization`);
  }
  assertDocumentCreateSignedBy(scope.signerUserId, input.expectedSignerUserId);
}

/** The scope as the served projection states it, before any signature check. */
function servedCreateScope(
  documentId: string,
  writerProjection: DocumentWriterProjectionResponse,
): DocumentCreateScope {
  const create = readServedDocumentCreate(documentId, writerProjection);
  return {
    birthContainerIds: create.linkedContainerIds,
    birthOrganizationId: create.organizationId,
    headContainerIds:
      readLinkedContainerIdsFromDocumentManifest(writerProjection),
    headOrganizationId: readAccessManifest(
      writerProjection.documentManifest.manifest,
      `${LABEL} manifest`,
    ).organizationId,
    signerUserId: create.signerUserId,
  };
}

/**
 * The same scope, read from the manifests whose signatures verified. It
 * walks verified manifests by their signed predecessor hashes, where
 * `readServedDocumentCreate` walks the wire bundles the server sent, so the
 * two cannot share a walk: this one is what makes the scope a verified fact.
 */
function verifiedCreateScope(
  documentId: string,
  authorization: DocumentWriterProjectionAuthorization | undefined,
): DocumentCreateScope {
  const head = authorization?.headManifest;
  if (!authorization || !head) {
    throw new Error(`${LABEL} adoption requires a verified document head`);
  }
  const visited = new Set<string>();
  let create: VerifiedDocumentLinkSetManifest = head;
  for (;;) {
    if (create.state.documentId !== documentId) {
      throw new KeyingVerificationError(
        "object_mismatch",
        `${LABEL} manifest chain names another document`,
      );
    }
    const previousHash = create.state.previousManifestHash;
    if (previousHash === null) break;
    const previous = visited.has(previousHash)
      ? undefined
      : authorization.documentManifestByHash.get(previousHash);
    if (!previous) {
      throw new KeyingVerificationError(
        "invalid_shape",
        `${LABEL} does not expose its create event`,
      );
    }
    visited.add(previousHash);
    create = previous;
  }
  return {
    birthContainerIds: create.state.linkedContainerIds,
    birthOrganizationId: create.state.organizationId,
    headContainerIds: head.state.linkedContainerIds,
    headOrganizationId: head.state.organizationId,
    signerUserId: create.event.event.signerUserId,
  };
}

/**
 * Recover a committed retry only when the served document is this user's own
 * create. It is then adopted as its verified head has it now, links and
 * content-key bundle included, as on any device that held the document before
 * a peer changed it: the document's lanes place the record, and a bundle left
 * stale by a folder rekey heals on the adopted record's next sync.
 */
export async function adoptExistingRemoteDocument(
  input: RemoteDocumentAdoptionInput,
): Promise<CreateRemoteDocumentResult | null> {
  const read = await input.apiClient.getDocumentWriterProjectionResult(
    input.documentId,
    { reportErrors: false, stillCurrent: input.stillCurrent },
  );
  // A read that outlived its caller says nothing about the queued create.
  if (input.stillCurrent?.() === false) return null;
  if (!read.ok) {
    // A refusal means the id is taken by a document this user may not read:
    // a peer may have moved it out of reach. The write queue says so, as it
    // does when the create's container cannot be read, instead of retrying
    // the create unseen on every pass. Any other failed read is a benign
    // conflict: a later pass retries the adoption.
    if (read.status === 403) {
      read.report();
      await input.onTerminalSubmitFailure?.(read);
    }
    return null;
  }
  const writerProjection = read.data;

  // Reject a foreign collision before verification can pin its checkpoints.
  // A refusal drops any held bundles the projection took, so a retry
  // fetches them.
  await checkWithHeldBundleRecovery(
    {
      execSql: input.execSql,
      projection: writerProjection,
      stillCurrent: input.stillCurrent,
    },
    async () =>
      assertOwnCreate(
        input,
        servedCreateScope(input.documentId, writerProjection),
      ),
  );
  const verifiedByHash = new Map<string, VerifiedContainerAccessManifest>();
  const principalPolicyCache = new Map<string, VerifiedPrincipalPolicy>();
  const verified: {
    authorization?: DocumentWriterProjectionAuthorization | undefined;
  } = {};
  await assertDocumentWriterProjectionConsistent(writerProjection, {
    // A peer's folder rekey since the create leaves the bundle wrapped to
    // superseded targets; document sync accepts that and heals it.
    allowStaleContentKeyBundle: true,
    execSql: input.execSql,
    onVerifiedAuthorization: (authorization) => {
      verified.authorization = authorization;
    },
    principalPolicyCache,
    verifiedByHash,
    ...projectionVerificationOptions(input),
  });
  assertOwnCreate(
    input,
    verifiedCreateScope(input.documentId, verified.authorization),
  );
  const contentKey = await unwrapDocumentContentKeyFromWriterProjection({
    execSql: input.execSql,
    principalPolicyCache,
    secretKey: input.targetSecretKey,
    verifiedByHash,
    writerProjection,
    ...projectionVerificationOptions(input),
  });
  if (input.stillCurrent?.() === false) return null;
  input.apiClient.primeDocumentWriterProjection(
    writerProjection.documentId,
    writerProjection,
  );
  return {
    contentKey,
    documentId: writerProjection.documentId,
    persistedState:
      persistedDocumentCreateStateFromWriterProjection(writerProjection),
    writerProjection,
  };
}
