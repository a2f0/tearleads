import {
  isOrganizationContainerGrantSubjectType,
  isOrganizationGroupContainerAccessLevel,
} from "@tearleads/validators/response";
import { errorMessage } from "../../data/shared/errorMessage";
import {
  readRecordInteger,
  readRecordNullableString,
  readRecordString,
} from "../../data/shared/recordReaders";
import type { EngineClient } from "../../engine";
import type {
  ContainerInfoGrantRow,
  ContainerInfoPathEntry,
} from "../../workflows/container-contents/info/containerInfoTypes";
import {
  type EngineRemoteWorkflowOptions,
  isPlainRecord,
  readRecordField,
} from "../engineRemoteWorkflow";
import { readEngineSyncStatus, watchForStatus } from "../engineStatusWait";
import { runEngineRemoteContainerMutation } from "./engineContainerRemoteWorkflow";

/** How long a read waits for live sync to give the engine its credentials. */
const CREDENTIALS_WAIT_MS = 10_000;

/** A folder on the way from the top one down to the one that was asked for. */
export interface EngineFolderAccessLevel extends ContainerInfoPathEntry {
  parentContainerKeyEpochId: string | null;
}

/**
 * Who can open a folder, as the engine has checked it against the signed state of
 * the folder and of each one above it. `unavailable` is a folder that the server
 * does not hand out to this user, which is not the same as one nobody can open.
 */
export type EngineFolderAccess =
  | {
      /** The folder's own grants and those of the folders above, in order. */
      readonly grants: ContainerInfoGrantRow[];
      /** The last one is the folder itself. */
      readonly levels: EngineFolderAccessLevel[];
      readonly status: "read";
    }
  | { readonly status: "unavailable" };

export function readAccessRows<T>(
  value: unknown,
  label: string,
  readRow: (row: Readonly<Record<string, unknown>>, label: string) => T,
): T[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((row, index) => {
    const rowLabel = `${label}[${index}]`;
    if (!isPlainRecord(row)) throw new Error(`${rowLabel} must be an object`);
    return readRow(row, rowLabel);
  });
}

function readGrant(
  row: Readonly<Record<string, unknown>>,
  label: string,
): ContainerInfoGrantRow {
  const accessLevel = readRecordString(row, "accessLevel", label);
  const subjectType = readRecordString(row, "subjectType", label);
  const inherited = readRecordField(row, "inherited");
  if (
    !isOrganizationGroupContainerAccessLevel(accessLevel) ||
    !isOrganizationContainerGrantSubjectType(subjectType) ||
    typeof inherited !== "boolean"
  ) {
    throw new Error(`${label} is no grant`);
  }
  return {
    accessLevel,
    inherited,
    sourceContainerId: readRecordString(row, "sourceContainerId", label),
    subjectId: readRecordString(row, "subjectId", label),
    subjectType,
  };
}

function readLevel(
  row: Readonly<Record<string, unknown>>,
  label: string,
): EngineFolderAccessLevel {
  const text = (key: string) => readRecordString(row, key, label);
  const textOrNull = (key: string) => readRecordNullableString(row, key, label);
  const count = (key: string) => readRecordInteger(row, key, label);
  return {
    containerId: text("containerId"),
    containerKeyEpoch: count("containerKeyEpoch"),
    containerKeyEpochId: text("containerKeyEpochId"),
    directGrantCount: count("directGrantCount"),
    eventHash: text("eventHash"),
    keyEpochHash: text("keyEpochHash"),
    keyTargetHash: text("keyTargetHash"),
    manifestHash: text("manifestHash"),
    manifestHistoryCount: count("manifestHistoryCount"),
    parentContainerId: textOrNull("parentContainerId"),
    parentContainerKeyEpochId: textOrNull("parentContainerKeyEpochId"),
    parentManifestHash: textOrNull("parentManifestHash"),
    recipientTargetCount: count("recipientTargetCount"),
    referencedPrincipalCount: count("referencedPrincipalCount"),
    wrapCount: count("wrapCount"),
  };
}

function readFolderAccess(
  data: Readonly<Record<string, unknown>>,
): EngineFolderAccess {
  const status = readRecordField(data, "status");
  if (status === "unavailable") return { status };
  if (status !== "read") throw new Error("The engine did not read the folder");
  const levels = readAccessRows(
    readRecordField(data, "levels"),
    "levels",
    readLevel,
  );
  const grants = readAccessRows(
    readRecordField(data, "grants"),
    "grants",
    readGrant,
  );
  return { grants, levels, status };
}

/** Whether the engine has its credentials, now or before the wait is over. */
async function waitForEngineSyncCredentials(
  client: EngineClient,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const watch = watchForStatus(
    client,
    (status) => status.credentialsInstalled,
    CREDENTIALS_WAIT_MS,
    signal,
  );
  try {
    const now = await readEngineSyncStatus(client);
    if (now) watch.see(now);
    return (await watch.promise) !== "gave-up";
  } finally {
    watch.stop();
  }
}

/**
 * Runs a stepped access read, waiting once for live sync to install credentials
 * when the engine refuses an early call.
 */
export async function runEngineAccessReadWithCredentials<T>(
  client: EngineClient,
  run: () => Promise<T>,
  options?: EngineRemoteWorkflowOptions,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const isEarly = errorMessage(error).includes("installed sync credentials");
    if (
      !isEarly ||
      !(await waitForEngineSyncCredentials(client, options?.signal))
    ) {
      throw error;
    }
    return run();
  }
}

/**
 * Reads who can open a folder. The engine answers from its checked copy if that is
 * current, and otherwise reads the folder and checks it. An answer that does not
 * fit its signatures is refused and recorded as a security incident.
 *
 * The engine checks a folder only once live sync has given it credentials, which
 * takes a moment after a start. A read that comes before waits for them.
 */
export function runEngineReadFolderAccess(
  client: EngineClient,
  containerId: string,
  options?: EngineRemoteWorkflowOptions,
): Promise<EngineFolderAccess> {
  return runEngineAccessReadWithCredentials(
    client,
    async () =>
      readFolderAccess(
        await runEngineRemoteContainerMutation(
          client,
          { containerId, operation: "readFolderAccess" },
          options,
        ),
      ),
    options,
  );
}
