import { expect } from "bun:test";
import { startApiServer } from "@tearleads/bob-and-alice/harness/apiServer";
import { Device } from "@tearleads/bob-and-alice/harness/device";
import { expectStaysRemoved } from "@tearleads/bob-and-alice/harness/deviceRemoval";
import { readPreparedText } from "@tearleads/bob-and-alice/harness/documentReads";
import { expectAccess } from "@tearleads/bob-and-alice/harness/expectations";
import {
  expectFolderGone,
  expectPurged,
} from "@tearleads/bob-and-alice/harness/purges";
import { until } from "@tearleads/bob-and-alice/harness/until";
import type { SharedDocument } from "@tearleads/bob-and-alice/harness/world";
import { expectFiles } from "@tearleads/bob-and-alice/harness/worldAttachments";
import { type ChaosState, isOffline } from "./chaosState";
import {
  dropSnapshot,
  restoreDatabase,
  snapshotDatabase,
} from "./databaseSnapshot";
import { unexpectedIncidents } from "./expectedIncidents";
import { connectRealtimeSocket } from "./realtimeClient";
import { dropRealtimeHub } from "./serverFaults";
import { describeIncident, incidentCodes, refusalCodes } from "./sharedFolder";
import { wipeKeyValueStore } from "./storageLoss";
import { corruptNewestUpdate } from "./tampering";

function allDevices({ users }: ChaosState): readonly Device[] {
  return users.flatMap(({ devices }) => devices);
}

/** Fails with what each incident is, since that tells two failures apart. */
function expectNoUnexpectedIncidents(state: ChaosState): void {
  const found = unexpectedIncidents(state.world, state.expectedIncidents);
  if (found.length === 0) return;
  const lines = found.map(
    ({ device, incident }) =>
      `${device}: unexpected incident ${describeIncident(incident)}`,
  );
  throw new Error([...lines, JSON.stringify(found, null, 2)].join("\n"));
}

/**
 * Every device shows each note as the model has it, and nothing that was purged,
 * with nothing unexplained. One that is offline may be behind.
 */
export async function verifyWorldState(state: ChaosState): Promise<void> {
  for (const document of state.documents.values()) {
    await expectAccess(state.world, document, isOffline);
    await expectFiles(state.world, document, isOffline);
  }
  const notes = [
    ...state.documents.values(),
    ...state.purged.documents.values(),
  ];
  for (const removed of state.users.flatMap((user) => user.removedDevices)) {
    await expectStaysRemoved(state.world, notes, removed);
  }
  for (const folder of state.purged.folders.values()) {
    await expectFolderGone(state.world, folder, isOffline);
  }
  for (const document of state.purged.documents.values()) {
    await expectPurged(state.world, document, isOffline);
  }
  expectNoUnexpectedIncidents(state);
}

/** Waits until no device is still working on what it had asked for. */
async function settleDevices(state: ChaosState): Promise<void> {
  for (const device of allDevices(state)) await device.idle();
}

/**
 * Ends every session, and waits until each device that is online has signed in
 * again. The others find out when they return.
 */
export async function wipeSessions(state: ChaosState): Promise<void> {
  const refusedRefreshes = (device: Device) =>
    refusalCodes(device).filter((code) => code === "session_refresh_required")
      .length;
  const devices = allDevices(state).filter((device) => !isOffline(device));
  const before = new Map(
    devices.map((device) => [device, refusedRefreshes(device)]),
  );
  wipeKeyValueStore();
  // Let each device observe a fresh `session_refresh_required` refusal and
  // finish silent key-based re-authentication so a single-shot `discover()`
  // doesn't race the 401 -> renew cycle.
  for (const device of devices) {
    await (await device.tree()).refresh().catch(() => false);
    await until(
      () => device.sdk.session.isAuthenticated,
      `${device.label} silent session renewal after KV wipe`,
    );
    await device.idle();
    expect(refusedRefreshes(device)).toBeGreaterThan(before.get(device) ?? 0);
  }
}

/** Closes every realtime socket, and expects `device` to get a new one. */
export async function dropRealtimeHubUnder(
  device: Device,
  rootId: string,
): Promise<void> {
  const socket = await connectRealtimeSocket(device);
  try {
    await socket.declare([rootId]);
    expect(dropRealtimeHub()).toBeGreaterThanOrEqual(1);
    expect((await socket.waitForClose()).code).toBe(1012);
  } finally {
    socket.close();
  }
  const reconnected = await connectRealtimeSocket(device);
  try {
    expect(await reconnected.declare([rootId])).toEqual([rootId]);
  } finally {
    reconnected.close();
  }
}

/**
 * Damages the newest update of `document`, expects a fresh install to refuse it,
 * and repairs it.
 */
export async function corruptAndRepairUpdate(
  state: ChaosState,
  document: SharedDocument,
): Promise<void> {
  const { documentId } = document;
  // A device merges repeats of an incident, so an unexplained one has to be
  // found before this fault explains the next.
  expectNoUnexpectedIncidents(state);
  const from = Date.now();
  const repair = await corruptNewestUpdate(documentId);
  const probe = await Device.login(
    await startApiServer(),
    "probe-tamper",
    state.alice.keys,
  );
  try {
    const ref = state.world.documentRef(document);
    expect(await readPreparedText(probe, ref)).toBe("");
    expect(incidentCodes(probe)).toContain("invalid_shape document.sync");
    await repair();
    await settleDevices(state);
    state.expectedIncidents.add({
      documentId,
      from,
      incident: "invalid_shape document.sync",
      until: Date.now(),
    });
    expect(await readPreparedText(probe, ref)).toBe(
      state.world.model.latestText(documentId),
    );
  } catch (error) {
    await repair().catch(() => undefined);
    throw error;
  } finally {
    probe.dispose();
  }
}

/**
 * Restores a backup that is older than one edit of `document`, and edits again.
 * Devices also sync by themselves, so a peer may have pulled the edit before it
 * is lost. It must converge all the same.
 */
export async function loseEditToRestore(
  state: ChaosState,
  document: SharedDocument,
  edits: {
    readonly lose: () => Promise<void>;
    readonly resend: () => Promise<void>;
  },
): Promise<void> {
  const { alice, world } = state;
  const epochBefore = await world.contentKeyEpoch(alice, document);
  const requests = allDevices(state).map(({ transport }) => ({
    from: transport.history.length,
    transport,
  }));
  const backup = await snapshotDatabase();
  await edits.lose();
  const hasNewFolderKey = requests.some(({ from, transport }) =>
    transport.history
      .slice(from)
      .some(({ path }) => /^\/containers\/[^/]+\/rekey$/.test(path)),
  );
  if (hasNewFolderKey) {
    // After a device was removed, the next edit gives the folder a new key. The
    // device that made it refuses a server without it, for good, so this is not
    // a fault to recover from: see restoreRevocation.test.ts.
    await dropSnapshot(backup);
    return edits.resend();
  }
  const epochAfter = await world.contentKeyEpoch(alice, document);
  expectNoUnexpectedIncidents(state);
  const from = Date.now();
  await restoreDatabase(backup);
  await edits.resend();
  if (epochAfter > epochBefore) {
    // The edit above rotates the key again. Until then, each device that had
    // pulled the lost rotation meets a key older than its own.
    await settleDevices(state);
    state.expectedIncidents.add({
      documentId: document.documentId,
      from,
      incident: "rollback document.content_key_rewind",
      until: Date.now(),
    });
  }
}
