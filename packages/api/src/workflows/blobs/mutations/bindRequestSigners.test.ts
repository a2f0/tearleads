import { expect, test } from "bun:test";
import { bindRequestSigners } from "./bindRequestSigners";

type BindRequest = Parameters<typeof bindRequestSigners>[0];

const event = { signerDeviceId: "event", signerKeyFingerprint: "event-key" };
const header = (name: string) => ({
  writeHeader: { writerDeviceId: name, writerKeyFingerprint: `${name}-key` },
});

test("a bind names the signer of every artifact it verifies", () => {
  const request = {
    documentSync: { outgoingUpdates: [header("first"), header("second")] },
    event,
    stagedBlob: header("blob"),
  } as unknown as BindRequest;
  // The carried sync's headers are verified under the bind's key too, so a
  // device name on one of them is checked like the event's.
  expect(bindRequestSigners(request)).toEqual([
    { deviceName: "event", fingerprint: "event-key" },
    { deviceName: "blob", fingerprint: "blob-key" },
    { deviceName: "first", fingerprint: "first-key" },
    { deviceName: "second", fingerprint: "second-key" },
  ]);
});

test("a bind of an existing blob with no carried sync names its event", () => {
  expect(bindRequestSigners({ event } as unknown as BindRequest)).toEqual([
    { deviceName: "event", fingerprint: "event-key" },
  ]);
});
