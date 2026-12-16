import { readExactBlobBytes } from "../blobs/blobContracts";
import {
  getRustBackupClient,
  unwrapRustInvalidArgument,
} from "../shared/rustClient";
import { BACKUP_FORMAT_VERSION, BACKUP_HEADER_SIZE } from "./backupConstants";
import { copyToArrayBufferBytes } from "./backupCrypto";
import type { BackupByteSource, BackupHeader } from "./backupTypes";

function parseBackupFileHeader(bytes: Uint8Array): BackupHeader {
  const response = unwrapRustInvalidArgument(() =>
    getRustBackupClient().parseBackupFileHeader({ bytes }),
  );
  if (response.version !== BACKUP_FORMAT_VERSION) {
    throw new Error("Backup file version is not supported.");
  }
  return {
    baseIv: copyToArrayBufferBytes(response.baseIv),
    encrypted: response.encrypted,
    flags: response.flags,
    kdfIterations: response.kdfIterations,
    rawHeaderBytes: copyToArrayBufferBytes(response.rawHeaderBytes),
    salt: copyToArrayBufferBytes(response.salt),
    version: BACKUP_FORMAT_VERSION,
  };
}

export async function readBackupFileHeader(
  source: BackupByteSource,
): Promise<BackupHeader> {
  if (source.byteLength < BACKUP_HEADER_SIZE) {
    throw new Error("Backup file format is not supported.");
  }
  const prefix = await readExactBlobBytes(source, 0, BACKUP_HEADER_SIZE);
  return parseBackupFileHeader(prefix);
}

export async function backupFileRequiresPassword(
  source: BackupByteSource | Uint8Array,
): Promise<boolean> {
  const header =
    source instanceof Uint8Array
      ? parseBackupFileHeader(source)
      : await readBackupFileHeader(source);
  return header.encrypted;
}
