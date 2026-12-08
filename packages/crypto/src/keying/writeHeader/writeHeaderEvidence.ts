import { isPlainObject } from "@tearleads/validators/isPlainObject";
import {
  type AuthorizingPathsEvidence,
  linkSetEvidence,
  type PathWriter,
  WHOLE_PATHS,
} from "../documentAccess/documentAccessEvidence";
import type { VerifyWriteHeaderInput } from "./writeHeaderTypes";

/*
 * What `@tearleads/core` reads of the verified values a write header's
 * verifier is handed, and of what its caller expects. Nothing here judges
 * the header. A value another verifier accepted crosses as the fields the
 * TypeScript read of it, and the paths that authorize the writer as
 * `documentAccessEvidence.ts` writes paths.
 */

type Authorization = NonNullable<
  | VerifyWriteHeaderInput["documentAuthorization"]
  | VerifyWriteHeaderInput["blobAuthorization"]
>;

/** The user a header that is not verified yet says wrote it. */
function claimedWriterUserId(header: unknown): string {
  if (!isPlainObject(header)) return "";
  const { writerUserId } = header;
  return typeof writerUserId === "string" ? writerUserId : "";
}

/** The containers a content key is wrapped for, and at which manifests. */
function targetsEvidence(
  targets:
    | readonly {
        readonly containerId: unknown;
        readonly containerManifestHash: unknown;
      }[]
    | undefined,
): unknown {
  return targets?.map(({ containerId, containerManifestHash }) => ({
    containerId,
    containerManifestHash,
  }));
}

/** An authorization as the core reads it: its key targets and its paths. */
type AuthorizationEvidence = AuthorizingPathsEvidence & Record<string, unknown>;

/** What `verifyWriteHeader` hands the core, before it is encoded. */
export interface WriteHeaderEvidence {
  readonly [expectation: string]: unknown;
  readonly documentAuthorization: AuthorizationEvidence | undefined;
  readonly blobAuthorization: AuthorizationEvidence | undefined;
}

/**
 * The verified values `verifyWriteHeader` is handed and what it holds the
 * header to, as the core reads them. `historical` says the authorizing paths
 * are read as of the states they cite.
 */
export function writeHeaderEvidence(
  {
    authorizationMembership,
    blobAuthorization,
    documentAuthorization,
    expectedAccessManifestHash,
    expectedObject,
    expectedTargetHash,
    header,
  }: VerifyWriteHeaderInput,
  write: PathWriter = WHOLE_PATHS,
): WriteHeaderEvidence {
  const membershipAt =
    authorizationMembership === "referenced" ? "referenced" : "current";
  const pathsOf = (authorization: Authorization) =>
    write.paths(
      authorization.authorizingContainerPaths,
      {
        membershipAt,
        principalPolicies: authorization.principalPolicies ?? [],
        // The paths are read for the writer the header names.
        userId: claimedWriterUserId(header),
      },
      "write header",
    );
  const blobKekTargets = blobAuthorization?.blobKekTargets;
  const documentKekTargets = documentAuthorization?.documentKekTargets;
  return {
    expectedAccessManifestHash,
    expectedTargetHash,
    expectedObject: expectedObject && {
      objectKind: expectedObject.objectKind,
      objectId: expectedObject.objectId,
      organizationId: expectedObject.organizationId,
    },
    historical: membershipAt === "referenced",
    documentAuthorization: documentAuthorization && {
      documentManifest: linkSetEvidence(documentAuthorization.documentManifest),
      documentKekTargets: {
        documentId: documentKekTargets?.documentId,
        linkSetManifestHash: documentKekTargets?.linkSetManifestHash,
        documentKeyTargetHash: documentKekTargets?.documentKeyTargetHash,
        targets: targetsEvidence(documentKekTargets?.targets),
      },
      ...pathsOf(documentAuthorization),
    },
    blobAuthorization: blobAuthorization && {
      blobKekTargets: {
        blobId: blobKekTargets?.blobId,
        organizationId: blobKekTargets?.organizationId,
        blobAccessManifestHash: blobKekTargets?.blobAccessManifestHash,
        blobKeyTargetHash: blobKekTargets?.blobKeyTargetHash,
        activeBindings: blobKekTargets?.activeBindingIds?.length,
        targets: targetsEvidence(blobKekTargets?.targets),
      },
      ...pathsOf(blobAuthorization),
    },
  };
}
