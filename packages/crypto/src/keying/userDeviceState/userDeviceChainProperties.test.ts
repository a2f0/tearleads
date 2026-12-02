import { expect, test } from "bun:test";
import fc from "fast-check";
import type { UserDeviceKeys } from "../../identity/userDeviceKeys";
import {
  assertUserDeviceChainExtendsCheckpoint,
  resolveUserDeviceSigner,
  userDeviceStateCheckpoint,
  verifyUserDeviceChain,
} from "./userDeviceChain";
import {
  createUserDevices,
  UserDeviceChainFixture,
} from "./userDeviceState.testFixtures";
import { activeUserDevices } from "./userDeviceStateTransition";
import type { UserDeviceChainProgress } from "./userDeviceStateTypes";
import { unwrapUserKeyEpochSecret } from "./userKeyEnvelopes";
import { openUserKeyring } from "./userKeyring";

/**
 * Generated histories of one user's devices. Each step picks an operation and
 * a signer by index into whatever is active when it runs, so every generated
 * plan is a history an honest user could produce.
 */
type Step =
  | { readonly kind: "pair"; readonly signer: number }
  | {
      readonly kind: "revoke";
      readonly signer: number;
      readonly target: number;
    }
  | { readonly kind: "rotate"; readonly signer: number };

const PROPERTY_RUNS = 6;
const index = fc.nat({ max: 7 });
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("pair" as const), signer: index }),
  fc.record({
    kind: fc.constant("revoke" as const),
    signer: index,
    target: index,
  }),
  fc.record({ kind: fc.constant("rotate" as const), signer: index }),
);

interface History {
  readonly chain: UserDeviceChainFixture;
  /** Every device ever paired, by device id. */
  readonly devices: Map<string, UserDeviceKeys>;
  /** The verified chain after each version. */
  readonly snapshots: UserDeviceChainProgress[];
}

/** Index `signer` among the active devices, or the root when it overflows. */
function pick(history: History, signer: number): UserDeviceKeys | undefined {
  const active = activeUserDevices(history.chain.verified);
  return history.devices.get(active[signer]?.deviceId ?? "");
}

async function run(steps: readonly Step[]): Promise<History> {
  const [first] = createUserDevices(1);
  if (!first) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(first);
  const history: History = {
    chain,
    devices: new Map([[first.deviceId, first]]),
    snapshots: [chain.verified],
  };
  for (const step of steps) {
    const signer = pick(history, step.signer);
    if (step.kind === "pair") {
      const [added] = createUserDevices(1);
      if (!added) throw new Error("missing device");
      history.devices.set(added.deviceId, added);
      await chain.apply({ add: [added], ...(signer ? { signer } : {}) });
    } else if (step.kind === "rotate") {
      await chain.apply({ rotate: true, ...(signer ? { signer } : {}) });
    } else {
      const target = pick(history, step.target);
      if (!target) continue;
      await chain.apply({ remove: [target], ...(signer ? { signer } : {}) });
    }
    history.snapshots.push(chain.verified);
  }
  return history;
}

test("any honest history replays to the chain its authors hold", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepArb, { maxLength: 6 }), async (steps) => {
      const { chain, snapshots } = await run(steps);
      const replayed = await verifyUserDeviceChain({
        identity: chain.identity,
        links: chain.links,
      });
      expect(replayed).toEqual({ ok: true, value: chain.verified });

      // Resuming from any verified prefix reaches the same head, and every
      // prefix is a checkpoint the head extends.
      for (const [position, snapshot] of snapshots.entries()) {
        const resumed = await verifyUserDeviceChain({
          identity: chain.identity,
          progress: snapshot,
          links: chain.links.slice(position + 1),
        });
        expect(resumed).toEqual(replayed);
        assertUserDeviceChainExtendsCheckpoint(
          chain.verified,
          userDeviceStateCheckpoint(snapshot),
        );
      }
    }),
    { numRuns: PROPERTY_RUNS },
  );
});

test("exactly the active devices hold the head key epoch and its history", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepArb, { maxLength: 6 }), async (steps) => {
      const { chain, devices } = await run(steps);
      const { head, keyEpochs } = chain.verified;
      const bundle = chain.bundles.at(-1);
      if (!bundle) throw new Error("missing bundle");
      const active = new Set(
        activeUserDevices(chain.verified).map((device) => device.deviceId),
      );
      expect(chain.secrets).toHaveLength(head.keyEpoch);

      for (const device of devices.values()) {
        const unwrapped = await unwrapUserKeyEpochSecret({
          state: head,
          keyEnvelopes: bundle.keyEnvelopes,
          deviceId: device.deviceId,
          secretKey: device.encapsulationKeyPair.secretKey,
        }).catch(() => null);
        if (!active.has(device.deviceId)) {
          expect(unwrapped).toBeNull();
          continue;
        }
        expect(unwrapped).toEqual(chain.secrets.at(-1) ?? null);
        if (!unwrapped || !bundle.sealedUserKeyring) continue;
        const predecessors = await openUserKeyring({
          keyring: bundle.sealedUserKeyring,
          currentSecret: unwrapped,
        });
        expect(predecessors.map((entry) => entry.secret)).toEqual(
          chain.secrets.slice(0, -1),
        );
        expect(
          predecessors.map((entry) => entry.userEncryptionKeyFingerprint),
        ).toEqual(
          keyEpochs
            .slice(0, -1)
            .map((epoch) => epoch.userEncryptionKeyFingerprint),
        );
      }
    }),
    { numRuns: PROPERTY_RUNS },
  );
});

test("a device signs for exactly the states that hold it active", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepArb, { maxLength: 6 }), async (steps) => {
      const { chain, snapshots } = await run(steps);
      const progress = chain.verified;
      for (const device of progress.devices) {
        for (const [position, snapshot] of snapshots.entries()) {
          const resolved = resolveUserDeviceSigner({
            progress,
            stateHash: progress.stateHashes[position] ?? "",
            deviceId: device.deviceId,
            signingKeyFingerprint: device.signingKeyFingerprint,
          });
          const wasActive = snapshot.head.devices.some(
            (entry) => entry.deviceId === device.deviceId,
          );
          expect(resolved.ok).toBe(wasActive);
        }
      }
    }),
    { numRuns: PROPERTY_RUNS },
  );
});
