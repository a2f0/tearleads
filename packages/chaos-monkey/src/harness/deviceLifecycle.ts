import type { Device } from "@tearleads/bob-and-alice/harness/device";
import type { User, World } from "@tearleads/bob-and-alice/harness/world";
import {
  exportLocalBackupBytes,
  restoreLocalBackupBytes,
} from "@tearleads/client-sdk";

/**
 * Pairs a fresh blank install under `user` approved by `approver`, yielding a
 * genuinely seedless device that holds only its own device keys and never sees
 * the user's recovery phrase or root private keys.
 */
export async function pairSeedlessDevice(
  world: World,
  user: User,
  approver: Device,
  label: string,
): Promise<{ readonly device: Device; readonly deviceId: string }> {
  const device = await world.openBlankDevice(label);
  try {
    const started = await device.sdk.devices.startPairing();
    if (started.status !== "started") {
      throw device.failure(`pairing start failed: ${started.status}`);
    }
    const inspected = await approver.sdk.devices.inspectPairing(
      started.pairing.token,
    );
    if (inspected.status !== "ready") {
      throw approver.failure(`pairing inspect failed: ${inspected.status}`);
    }
    const approved = await approver.sdk.devices.approvePairing(
      inspected.candidate,
      { label },
    );
    if (approved.status !== "approved") {
      throw approver.failure(`pairing approve failed: ${approved.status}`);
    }
    const polled = await device.sdk.devices.pollPairing(
      started.pairing.pairingId,
    );
    if (polled.status !== "approved") {
      throw device.failure(`pairing poll failed: ${polled.status}`);
    }
    const finished = await device.sdk.devices.finishPairing(
      started.pairing.pairingId,
    );
    if (finished.status !== "paired") {
      throw device.failure(`pairing finish failed: ${finished.status}`);
    }
    world.attachDevice(user, device);
    return { device, deviceId: finished.deviceId };
  } catch (error) {
    device.dispose();
    throw error;
  }
}

/** The enrolled device id of `device`'s current session, or null for root. */
export async function currentDeviceId(device: Device): Promise<string | null> {
  const sessions = await device.sdk.session.listSessions();
  const current = sessions.find((session) => session.isCurrent);
  return current?.deviceId ?? null;
}

/** The local summary row `device` holds for `documentId`. */
export async function heldDocumentSummary(device: Device, documentId: string) {
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  const note = (await device.sdk.documents.list())?.rows.find(
    (row) => row.id === localId,
  );
  if (!note) throw device.failure(`does not hold document ${documentId}`);
  return note;
}

/** Exports `device`'s local `.tbu` v19 backup bytes using the public SDK API. */
export async function exportDeviceBackup(
  device: Device,
  password?: string,
): Promise<Uint8Array> {
  const execSql = device.sdk.database.execSql;
  if (!execSql) throw device.failure("database is not ready for backup export");
  const exported = await exportLocalBackupBytes({
    blobStore: device.sdk.blobs.store,
    databaseId: device.sdk.database.id,
    execSql,
    includeBlobs: true,
    kdfIterations: password ? 10_000 : undefined,
    password,
    signingFingerprint: device.sdk.identity.signingFingerprint,
  });
  return exported.bytes;
}

/** Restores `.tbu` v19 backup bytes onto `device` using the public SDK API. */
export async function restoreDeviceBackup(
  device: Device,
  bytes: Uint8Array,
  password?: string,
): Promise<void> {
  const execSql = device.sdk.database.execSql;
  if (!execSql) {
    throw device.failure("database is not ready for backup restore");
  }
  await restoreLocalBackupBytes({
    blobStore: device.sdk.blobs.store,
    bytes,
    execSql,
    password,
    securityIncidents: device.sdk.securityIncidents,
  });
}
