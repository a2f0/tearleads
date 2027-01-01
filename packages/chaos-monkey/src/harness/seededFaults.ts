import { expect } from "bun:test";
import { startApiServer } from "@tearleads/bob-and-alice/harness/apiServer";
import { Device } from "@tearleads/bob-and-alice/harness/device";
import { readPreparedText } from "@tearleads/bob-and-alice/harness/documentReads";
import { expectAccess } from "@tearleads/bob-and-alice/harness/expectations";
import { until } from "@tearleads/bob-and-alice/harness/until";
import type { World } from "@tearleads/bob-and-alice/harness/world";
import { restoreDatabase, snapshotDatabase } from "./databaseSnapshot";
import { ExpectedIncidents, unexpectedIncidents } from "./expectedIncidents";
import { connectRealtimeSocket } from "./realtimeClient";
import { sendRestoredEdits } from "./restoredEdits";
import {
  type CandidateAction,
  type ChaosRunState,
  createSeededRng,
  editNote,
  grantKey,
  pushDirectShareCandidates,
  pushDocumentLinkCandidates,
  pushEditAndDeviceCandidates,
  pushFolderAndDocumentCandidates,
  pushGroupCandidates,
  type SeededRng,
} from "./seededFaultActions";
import {
  dropRealtimeHub,
  rotateDocumentSyncCursorHmacKey,
} from "./serverFaults";
import { incidentCodes, refusalCodes } from "./sharedFolder";
import { wipeKeyValueStore } from "./storageLoss";
import { corruptNewestUpdate } from "./tampering";

async function runWipeKeyValueStoreFault(
  state: ChaosRunState,
): Promise<string> {
  const beforeCounts = new Map<
    (typeof state.allUsers)[number]["devices"][number],
    number
  >();
  for (const user of state.allUsers) {
    for (const device of user.devices) {
      beforeCounts.set(
        device,
        refusalCodes(device).filter(
          (code) => code === "session_refresh_required",
        ).length,
      );
    }
  }
  wipeKeyValueStore();
  // Let each device observe a fresh `session_refresh_required` refusal and
  // finish silent key-based re-authentication so a single-shot `discover()`
  // doesn't race the 401 -> renew cycle.
  for (const user of state.allUsers) {
    for (const device of user.devices) {
      await (await device.tree()).refresh().catch(() => false);
      await until(
        () => device.sdk.session.isAuthenticated,
        `${device.label} silent session renewal after KV wipe`,
      );
      await device.idle();
      const afterCount = refusalCodes(device).filter(
        (code) => code === "session_refresh_required",
      ).length;
      expect(afterCount).toBeGreaterThan(beforeCounts.get(device) ?? 0);
    }
  }
  return "fault:wipeKeyValueStore()";
}

async function runDropRealtimeHubFault(state: ChaosRunState): Promise<string> {
  const user = state.rng.pick(state.allUsers);
  const device = state.rng.pick(user.devices);
  const rootId = state.rootContainerIds.get(user.userId);
  if (!rootId) throw new Error(`Missing root container for ${user.name}`);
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
  return `fault:dropRealtimeHub(${device.label} reconnected)`;
}

async function runCorruptUpdateFault(state: ChaosRunState): Promise<string> {
  const doc = state.rng.pick(state.documents);
  // A device merges repeats of an incident, so an unexplained one has to be
  // found before this fault explains the next.
  expectNoUnexpectedIncidents(state);
  const from = Date.now();
  const repair = await corruptNewestUpdate(doc.documentId);
  const origin = await startApiServer();
  const probe = await Device.login(
    origin,
    `probe-tamper-${state.stepIndex}`,
    state.alice.keys,
  );
  try {
    const ref = state.world.documentRef(doc);
    expect(await readPreparedText(probe, ref)).toBe("");
    expect(incidentCodes(probe)).toContain("invalid_shape document.sync");
    await repair();
    await settleDevices(state);
    state.expectedIncidents.add({
      documentId: doc.documentId,
      from,
      incident: "invalid_shape document.sync",
      until: Date.now(),
    });
    expect(await readPreparedText(probe, ref)).toBe(
      state.world.model.latestText(doc.documentId),
    );
  } catch (error) {
    await repair().catch(() => undefined);
    throw error;
  } finally {
    probe.dispose();
  }
  return `fault:corruptNewestUpdate+repair(${doc.documentId.slice(0, 8)})`;
}

/** Waits until no device is still working on what it had asked for. */
async function settleDevices(state: ChaosRunState): Promise<void> {
  for (const { devices } of state.world.allUsers) {
    for (const device of devices) await device.idle();
  }
}

// Runs the pre-restore edit and `restoreDatabase(backup)` back-to-back. Devices
// also sync by themselves, so a peer may have pulled the edit before it is lost.
// It must converge all the same.
async function runSnapshotRestoreLostEditFault(
  state: ChaosRunState,
): Promise<string> {
  const doc = state.rng.pick(state.documents);
  const epochBefore = await state.world.contentKeyEpoch(state.alice, doc);
  const backup = await snapshotDatabase();
  await editNote(state, state.alice, doc, "lost-before-restore");
  const epochAfter = await state.world.contentKeyEpoch(state.alice, doc);
  expectNoUnexpectedIncidents(state);
  const from = Date.now();
  await restoreDatabase(backup);
  await editNote(state, state.alice, doc, "resent-after-restore");
  if (epochAfter > epochBefore) {
    // The edit above rotates the key again. Until then, each device that had
    // pulled the lost rotation meets a key older than its own.
    await settleDevices(state);
    state.expectedIncidents.add({
      documentId: doc.documentId,
      from,
      incident: "rollback document.content_key_rewind",
      until: Date.now(),
    });
  }
  return `fault:snapshotRestoreLostEdit(${doc.documentId.slice(0, 8)})`;
}

function pushChaosFaultCandidates(
  state: ChaosRunState,
  candidates: CandidateAction[],
): void {
  candidates.push(
    { weight: 3, run: () => runWipeKeyValueStoreFault(state) },
    {
      weight: 3,
      async run() {
        state.cleanups.push(rotateDocumentSyncCursorHmacKey());
        return "fault:rotateDocumentSyncCursorHmacKey()";
      },
    },
    { weight: 2, run: () => runDropRealtimeHubFault(state) },
    { weight: 2, run: () => runCorruptUpdateFault(state) },
  );

  if (state.documents.length > 0) {
    candidates.push({
      weight: 2,
      run: () => runSnapshotRestoreLostEditFault(state),
    });
  }
}

function pickWeighted(
  rng: SeededRng,
  candidates: readonly CandidateAction[],
): CandidateAction {
  const total = candidates.reduce((sum, item) => sum + item.weight, 0);
  let cursor = rng.next() * total;
  for (const candidate of candidates) {
    cursor -= candidate.weight;
    if (cursor <= 0) return candidate;
  }
  const fallback = candidates.at(-1);
  if (!fallback) throw new Error("Expected at least one candidate action");
  return fallback;
}

function expectNoUnexpectedIncidents(state: ChaosRunState): void {
  expect(unexpectedIncidents(state.world, state.expectedIncidents)).toEqual([]);
}

async function verifyWorldState(state: ChaosRunState): Promise<void> {
  for (const doc of state.documents) {
    await expectAccess(state.world, doc);
  }
  expectNoUnexpectedIncidents(state);
}

export interface SeededChaosRunResult {
  readonly seed: number;
  readonly steps: number;
  readonly transcript: readonly string[];
  readonly faultsInjected: number;
}

/**
 * Executes a deterministic seeded mix of access-control mutations, edits,
 * device restarts, and recoverable chaos faults, checking every live document
 * against `world.model` (`AccessModel`) and verifying zero unexpected security
 * incidents. On failure, rethrows with the seed, exact repro command, and
 * full numbered transcript.
 */
export async function runSeededChaosSequence(
  world: World,
  seed: number,
  steps: number,
  cleanups: Array<() => void | Promise<void>>,
): Promise<SeededChaosRunResult> {
  const rng = createSeededRng(seed);
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, bob);
  await world.addToOrganization(alice, carol);

  const rootContainerIds = new Map<string, string>([
    [alice.userId, world.root(alice).id],
    [bob.userId, world.root(bob).id],
    [carol.userId, world.root(carol).id],
  ]);

  const shared = await world.createFolder(alice, world.root(alice), "Shared");
  const aux = await world.createFolder(alice, world.root(alice), "Aux");
  const initialDoc = await world.createDocument(alice, shared, "seed-0\n");
  await world.shareWithUser(alice, shared, bob);

  const state: ChaosRunState = {
    world,
    rng,
    alice,
    bob,
    carol,
    peers: [bob, carol],
    allUsers: [alice, bob, carol],
    rootContainerIds,
    folders: [shared, aux],
    groups: [],
    documents: [initialDoc],
    directGrants: new Set([grantKey(shared.id, bob.userId)]),
    groupGrants: new Set(),
    expectedIncidents: new ExpectedIncidents(),
    cleanups,
    transcript: [
      `setup: org(alice,bob,carol), folders(Shared,Aux), doc#${initialDoc.documentId.slice(0, 8)}, share(Shared->bob)`,
    ],
    stepIndex: 0,
    editCounter: 0,
  };

  let faultsInjected = 0;
  try {
    for (let step = 1; step <= steps; step += 1) {
      state.stepIndex = step;
      const candidates: CandidateAction[] = [];
      pushFolderAndDocumentCandidates(state, candidates);
      pushDocumentLinkCandidates(state, candidates);
      pushDirectShareCandidates(state, candidates);
      pushGroupCandidates(state, candidates);
      pushEditAndDeviceCandidates(state, candidates);
      pushChaosFaultCandidates(state, candidates);

      const chosen = pickWeighted(rng, candidates);
      const summary = await chosen.run();
      if (summary.startsWith("fault:")) faultsInjected += 1;
      state.transcript.push(`${step}. ${summary}`);
      for (const doc of state.documents) {
        if (await sendRestoredEdits(world, doc)) {
          state.transcript.push(
            `   [refused edits sent: ${doc.documentId.slice(0, 8)}]`,
          );
        }
      }

      if (step % 6 === 0 || step === steps) {
        await verifyWorldState(state);
        const deviceCount = state.allUsers.reduce(
          (count, user) => count + user.devices.length,
          0,
        );
        state.transcript.push(
          `   [verified ${state.documents.length} doc(s), ${deviceCount} device(s)]`,
        );
      }
    }
    return {
      seed,
      steps,
      transcript: state.transcript,
      faultsInjected,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const repro = `CHAOS_SEED=${seed} CHAOS_STEPS=${steps} bun test packages/chaos-monkey/src/scenarios/seededFaultRunner.test.ts`;
    throw new Error(
      `Seeded chaos run failed (seed=${seed}, steps=${steps}): ${message}\nReproduce: ${repro}\nTranscript:\n${state.transcript.join("\n")}`,
      { cause: error },
    );
  }
}
