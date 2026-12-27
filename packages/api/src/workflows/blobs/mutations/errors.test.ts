import { expect, test } from "bun:test";
import {
  BLOB_MUTATION_ERROR_CODES,
  DOCUMENT_SYNC_ERROR_CODES,
} from "@tearleads/validators/response";
import { BlobKekTargetError } from "../../../access/read/blobKekTargets";
import { BlobContentKeyBundleError } from "../../../access/write/blobContentKeyStore";
import { DocumentMutationError } from "../../documents/mutations";
import { toMutationError } from "./errors";

test("toMutationError maps stale access state and container unavailability while keeping terminal errors uncoded", () => {
  expect(
    toMutationError(
      new DocumentMutationError(
        "authorizingContainerPathRefs[0][0] is stale",
        409,
        DOCUMENT_SYNC_ERROR_CODES.stateStale,
      ),
    ),
  ).toMatchObject({
    code: BLOB_MUTATION_ERROR_CODES.attachmentAccessStateStale,
    status: 409,
  });

  expect(
    toMutationError(
      new DocumentMutationError(
        "authorizingContainerPathRefs[0][0] container is unavailable",
        409,
        BLOB_MUTATION_ERROR_CODES.containerUnavailable,
      ),
    ),
  ).toMatchObject({
    code: BLOB_MUTATION_ERROR_CODES.containerUnavailable,
    status: 409,
  });

  expect(
    toMutationError(
      new BlobContentKeyBundleError(
        "Blob content-key targets do not match current KEK targets",
        409,
        "targets_mismatch",
      ),
    ),
  ).toMatchObject({
    code: BLOB_MUTATION_ERROR_CODES.attachmentAccessStateStale,
    status: 409,
  });

  expect(
    toMutationError(
      new BlobContentKeyBundleError(
        "Blob content-key target hash mismatch",
        409,
      ),
    ),
  ).toMatchObject({
    code: undefined,
    status: 409,
  });

  expect(
    toMutationError(
      new BlobKekTargetError("Container KEK parent epoch is stale", 409),
    ),
  ).toMatchObject({
    code: undefined,
    status: 409,
  });

  for (const code of ["40P01", "40001"]) {
    expect(
      toMutationError(Object.assign(new Error("tx conflict"), { code })),
    ).toMatchObject({
      code: undefined,
      status: 503,
    });
  }
});
