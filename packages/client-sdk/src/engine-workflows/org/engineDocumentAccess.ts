import {
  readRecordInteger,
  readRecordNullableString,
  readRecordString,
} from "../../data/shared/recordReaders";
import type { EngineClient } from "../../engine";
import type {
  DocumentInfoAuthorizingContainerPath,
  DocumentInfoRemoteAttachmentBinding,
  DocumentInfoRemoteDetails,
} from "../../workflows/container-contents/info/documentInfoTypes";
import {
  type EngineRemoteWorkflowOptions,
  readRecordField,
} from "../engineRemoteWorkflow";
import { runEngineRemoteContainerMutation } from "./engineContainerRemoteWorkflow";
import {
  readAccessRows,
  runEngineAccessReadWithCredentials,
} from "./engineFolderAccess";

/**
 * Verified remote document manifest, authorizing paths, keys, and active
 * attachment bindings returned by `readDocumentAccess`.
 */
export interface EngineDocumentAccessDetails {
  readonly activeAttachmentBindings: DocumentInfoRemoteAttachmentBinding[];
  readonly authorizingContainerPaths: DocumentInfoAuthorizingContainerPath[];
  readonly contentKeyEpoch: number;
  readonly contentKeyTargetCount: number;
  readonly contentKeyTargetHash: string;
  readonly currentManifestHash: string;
  readonly documentContainerManifestHistoryCount: number;
  readonly documentKekTargetCount: number;
  readonly documentKeyTargetHash: string | null;
  readonly documentManifestContainerPathCount: number;
  readonly documentManifestHistoryCount: number;
  readonly linkedContainerKeyEpochCount: number;
  readonly linkedContainerManifestCount: number;
  readonly linkSetManifestHash: string;
  readonly manifestEpoch: number | null;
  readonly previousManifestHash: string | null;
  readonly referencedPrincipalCount: number | null;
}

/**
 * Verified document access details checked by the Rust engine against signed
 * manifests, local checkpoints, group policies, and attachment signatures.
 * `unavailable` means the server reported `403`/`404` for the document.
 */
export type EngineDocumentAccess =
  | (EngineDocumentAccessDetails & { readonly status: "read" })
  | { readonly status: "unavailable" };

function readNullableInteger(
  row: Readonly<Record<string, unknown>>,
  key: string,
  label: string,
): number | null {
  const value = readRecordField(row, key);
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  throw new Error(`${label}.${key} must be an integer or null`);
}

function readOptionalNonEmptyString(
  row: Readonly<Record<string, unknown>>,
  key: string,
  label: string,
): string | undefined {
  const value = readRecordField(row, key);
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") {
    return value.length > 0 ? value : undefined;
  }
  throw new Error(`${label}.${key} must be a string or null`);
}

function readAttachmentBinding(
  row: Readonly<Record<string, unknown>>,
  label: string,
): DocumentInfoRemoteAttachmentBinding {
  const binding: DocumentInfoRemoteAttachmentBinding = {
    bindingId: readRecordString(row, "bindingId", label),
    blobId: readRecordString(row, "blobId", label),
    slotId: readRecordString(row, "slotId", label),
  };
  const optionalKeys = [
    "previousBindingId",
    "binderUserId",
    "binderDeviceId",
    "binderKeyFingerprint",
    "binderSignedAt",
    "uploaderUserId",
    "uploaderDeviceId",
    "uploaderKeyFingerprint",
    "uploaderSignedAt",
  ] as const;
  for (const key of optionalKeys) {
    const val = readOptionalNonEmptyString(row, key, label);
    if (val !== undefined) {
      binding[key] = val;
    }
  }
  return binding;
}

function readAuthorizingPath(
  row: Readonly<Record<string, unknown>>,
  label: string,
): DocumentInfoAuthorizingContainerPath {
  return {
    containerId: readRecordString(row, "containerId", label),
    containerKeyEpoch: readNullableInteger(row, "containerKeyEpoch", label),
    containerKeyEpochId: readRecordNullableString(
      row,
      "containerKeyEpochId",
      label,
    ),
    leafManifestHash: readRecordNullableString(row, "leafManifestHash", label),
    organizationId: readRecordString(row, "organizationId", label),
    pathLength: readRecordInteger(row, "pathLength", label),
  };
}

function readDocumentAccess(
  data: Readonly<Record<string, unknown>>,
): EngineDocumentAccess {
  const status = readRecordField(data, "status");
  if (status === "unavailable") return { status };
  if (status !== "read") {
    throw new Error("The engine did not read the document");
  }
  const label = "documentAccess";
  const text = (key: string) => readRecordString(data, key, label);
  const count = (key: string) => readRecordInteger(data, key, label);
  return {
    activeAttachmentBindings: readAccessRows(
      readRecordField(data, "activeAttachmentBindings"),
      "activeAttachmentBindings",
      readAttachmentBinding,
    ),
    authorizingContainerPaths: readAccessRows(
      readRecordField(data, "authorizingContainerPaths"),
      "authorizingContainerPaths",
      readAuthorizingPath,
    ),
    contentKeyEpoch: count("contentKeyEpoch"),
    contentKeyTargetCount: count("contentKeyTargetCount"),
    contentKeyTargetHash: text("contentKeyTargetHash"),
    currentManifestHash: text("currentManifestHash"),
    documentContainerManifestHistoryCount: count(
      "documentContainerManifestHistoryCount",
    ),
    documentKekTargetCount: count("documentKekTargetCount"),
    documentKeyTargetHash: readRecordNullableString(
      data,
      "documentKeyTargetHash",
      label,
    ),
    documentManifestContainerPathCount: count(
      "documentManifestContainerPathCount",
    ),
    documentManifestHistoryCount: count("documentManifestHistoryCount"),
    linkedContainerKeyEpochCount: count("linkedContainerKeyEpochCount"),
    linkedContainerManifestCount: count("linkedContainerManifestCount"),
    linkSetManifestHash: text("linkSetManifestHash"),
    manifestEpoch: readNullableInteger(data, "manifestEpoch", label),
    previousManifestHash: readRecordNullableString(
      data,
      "previousManifestHash",
      label,
    ),
    referencedPrincipalCount: readNullableInteger(
      data,
      "referencedPrincipalCount",
      label,
    ),
    status,
  };
}

/**
 * Reads verified document access, keying, and active attachment details from
 * the Rust engine. Any tampered projection, rollback, or invalid attachment
 * binding is refused and recorded in the engine's SQLite `security_incidents`
 * ledger.
 */
export function runEngineReadDocumentAccess(
  client: EngineClient,
  documentId: string,
  options?: EngineRemoteWorkflowOptions,
): Promise<EngineDocumentAccess> {
  return runEngineAccessReadWithCredentials(
    client,
    async () =>
      readDocumentAccess(
        await runEngineRemoteContainerMutation(
          client,
          { documentId, operation: "readDocumentAccess" },
          options,
        ),
      ),
    options,
  );
}

/**
 * Maps engine-verified document access details into the
 * `DocumentInfoRemoteDetails` shape rendered by Get Info.
 */
export function buildVerifiedDocumentInfoRemoteDetails(input: {
  readonly access: EngineDocumentAccessDetails;
}): DocumentInfoRemoteDetails {
  const { access } = input;
  return {
    activeAttachmentBindings: access.activeAttachmentBindings,
    authorizingContainerPaths: access.authorizingContainerPaths,
    contentKeyEpoch: access.contentKeyEpoch,
    contentKeyTargetCount: access.contentKeyTargetCount,
    contentKeyTargetHash: access.contentKeyTargetHash,
    currentManifestHash: access.currentManifestHash,
    documentContainerManifestHistoryCount:
      access.documentContainerManifestHistoryCount,
    documentKekTargetCount: access.documentKekTargetCount,
    documentKeyTargetHash: access.documentKeyTargetHash,
    documentManifestContainerPathCount:
      access.documentManifestContainerPathCount,
    documentManifestHistoryCount: access.documentManifestHistoryCount,
    linkedContainerKeyEpochCount: access.linkedContainerKeyEpochCount,
    linkedContainerManifestCount: access.linkedContainerManifestCount,
    linkSetManifestHash: access.linkSetManifestHash,
    manifestEpoch: access.manifestEpoch,
    previousManifestHash: access.previousManifestHash,
    referencedPrincipalCount: access.referencedPrincipalCount,
  };
}
