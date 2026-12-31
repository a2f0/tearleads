import {
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import {
  installRecoveryQrCamera,
  recoveryQrSide,
} from "../../../../test/helpers/identity/recoveryQrCameraTestKit";
import { recoveryKeyScanPhrase } from "../../../identity/recovery/recoveryKeyScanPhrase";
import { startRecoveryKeyCamera } from "./recoveryKeyCamera";
import type { RecoveryQrFrame } from "./recoveryKeyScanState";

let camera: ReturnType<typeof installRecoveryQrCamera> | undefined;
let cancel: (() => void) | undefined;
let nowSpy: ReturnType<typeof spyOn> | undefined;

async function flush(): Promise<void> {
  await jest.advanceTimersByTimeAsync(0);
}

beforeAll(async () => {
  // Preload the lazy decoder module once so fake timers never wait on module I/O.
  await import("qr/decode.js");
});

beforeEach(() => {
  jest.useFakeTimers();
  nowSpy = spyOn(performance, "now").mockReturnValue(0);
});

test("scanned phrases are normalized and oversized payloads are rejected", () => {
  const phrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x23),
  );
  expect(recoveryKeyScanPhrase(phrase.toUpperCase())).toBe(phrase);
  expect(recoveryKeyScanPhrase(`${" ".repeat(512)}${phrase}`)).toBeNull();
  expect(recoveryKeyScanPhrase("unrelated QR")).toBeNull();
  expect(
    recoveryKeyScanPhrase(phrase.split(" ").slice(0, 12).join(" ")),
  ).toBeNull();
});
afterEach(() => {
  cancel?.();
  cancel = undefined;
  camera?.restore();
  camera = undefined;
  nowSpy?.mockRestore();
  nowSpy = undefined;
  jest.useRealTimers();
});

test("decodes frames once and releases the camera after acceptance", async () => {
  camera = installRecoveryQrCamera("recovery test");
  const video = document.createElement("video");
  const onDecode = mock(() => true);
  const onError = mock(() => undefined);
  cancel = startRecoveryKeyCamera(video, { onDecode, onError });
  await flush();
  expect(onDecode).toHaveBeenCalledWith("recovery test");
  expect(onDecode).toHaveBeenCalledTimes(1);
  expect(camera.stopTrack).toHaveBeenCalledTimes(1);
  expect(video.srcObject).toBeNull();
  expect(onError).not.toHaveBeenCalled();
  expect(camera.getUserMedia).toHaveBeenCalledWith({
    audio: false,
    video: {
      facingMode: { ideal: "environment" },
      height: { ideal: 720 },
      width: { ideal: 1280 },
    },
  });
});

test("reports each unfinished frame with the code it located", async () => {
  camera = installRecoveryQrCamera("unrelated QR");
  const onFrame = mock((_frame: RecoveryQrFrame) => undefined);
  cancel = startRecoveryKeyCamera(document.createElement("video"), {
    onDecode: () => false,
    onError: () => undefined,
    onFrame,
  });
  await flush();
  expect(onFrame).toHaveBeenCalled();
  const rejected = onFrame.mock.calls[0]?.[0];
  expect(rejected?.rejected).toBe(true);
  expect(rejected?.outline).toHaveLength(4);
  expect(rejected?.width).toBeGreaterThan(0);
  expect(rejected?.height).toBeGreaterThan(0);

  camera.clearFrame();
  const calls = onFrame.mock.calls.length;
  await jest.advanceTimersByTimeAsync(80);
  await jest.advanceTimersByTimeAsync(80);
  expect(onFrame.mock.calls.length).toBe(calls + 2);
  const empty = onFrame.mock.calls.at(-1)?.[0];
  expect(empty?.rejected).toBe(false);
  expect(empty?.outline).toBeUndefined();
});

test("outlines are in the decoded frame's own pixels on a wide frame", async () => {
  camera = installRecoveryQrCamera("unrelated QR");
  const side = recoveryQrSide("unrelated QR");
  const placement = { width: 480, height: 320, x: 320, y: 120 };
  camera.setCodeInFrame("unrelated QR", placement);
  const onFrame = mock((_frame: RecoveryQrFrame) => undefined);
  cancel = startRecoveryKeyCamera(document.createElement("video"), {
    onDecode: () => false,
    onError: () => undefined,
    onFrame,
  });
  await flush();
  expect(onFrame).toHaveBeenCalled();
  const reported = onFrame.mock.calls[0]?.[0];
  expect(reported).toMatchObject({ width: 480, height: 320, rejected: true });
  for (const point of reported?.outline ?? []) {
    expect(point.x).toBeGreaterThanOrEqual(placement.x);
    expect(point.x).toBeLessThanOrEqual(placement.x + side);
    expect(point.y).toBeGreaterThanOrEqual(placement.y);
    expect(point.y).toBeLessThanOrEqual(placement.y + side);
  }
  expect(reported?.outline).toHaveLength(4);
});

test("a decode callback that closes the scan stops frame reports", async () => {
  camera = installRecoveryQrCamera("unrelated QR");
  const onFrame = mock(() => undefined);
  const onDecode = mock(() => {
    cancel?.();
    return false;
  });
  cancel = startRecoveryKeyCamera(document.createElement("video"), {
    onDecode,
    onError: () => undefined,
    onFrame,
  });
  await flush();
  expect(onDecode).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(200);
  expect(onDecode).toHaveBeenCalledTimes(1);
  expect(onFrame).not.toHaveBeenCalled();
  expect(camera.stopTrack).toHaveBeenCalledTimes(1);
});

test("an accepted frame is not reported as feedback", async () => {
  camera = installRecoveryQrCamera("recovery test");
  const onFrame = mock(() => undefined);
  const onDecode = mock(() => true);
  cancel = startRecoveryKeyCamera(document.createElement("video"), {
    onDecode,
    onError: () => undefined,
    onFrame,
  });
  await flush();
  expect(onDecode).toHaveBeenCalledTimes(1);
  expect(onFrame).not.toHaveBeenCalled();
});

test("cancellation releases a stream granted after the scan closed", async () => {
  camera = installRecoveryQrCamera("recovery test");
  const pending = Promise.withResolvers<MediaStream>();
  camera.getUserMedia.mockImplementation(() => pending.promise);
  const video = document.createElement("video");
  const onDecode = mock(() => true);
  cancel = startRecoveryKeyCamera(video, {
    onDecode,
    onError: () => undefined,
  });
  await flush();
  expect(camera.getUserMedia).toHaveBeenCalled();
  cancel();
  pending.resolve(camera.stream);
  await flush();
  expect(camera.stopTrack).toHaveBeenCalledTimes(1);
  expect(camera.play).not.toHaveBeenCalled();
  expect(onDecode).not.toHaveBeenCalled();
});

test("permission denial reports a safe actionable error", async () => {
  camera = installRecoveryQrCamera("recovery test");
  camera.getUserMedia.mockRejectedValue(
    new DOMException("private details", "NotAllowedError"),
  );
  const onError = mock(() => undefined);
  cancel = startRecoveryKeyCamera(document.createElement("video"), {
    onDecode: () => true,
    onError,
  });
  await flush();
  expect(onError).toHaveBeenCalledWith(
    expect.stringContaining("Camera access was denied"),
  );
  expect(camera.play).not.toHaveBeenCalled();
});

test("failed video playback releases the acquired stream", async () => {
  camera = installRecoveryQrCamera("recovery test");
  camera.play.mockRejectedValue(new Error("play failed"));
  const onError = mock(() => undefined);
  const video = document.createElement("video");
  cancel = startRecoveryKeyCamera(video, { onDecode: () => true, onError });
  await flush();
  expect(onError).toHaveBeenCalled();
  expect(camera.stopTrack).toHaveBeenCalledTimes(1);
  expect(video.srcObject).toBeNull();
});

test("immediate cancellation never requests camera permission", async () => {
  camera = installRecoveryQrCamera("recovery test");
  cancel = startRecoveryKeyCamera(document.createElement("video"), {
    onDecode: () => true,
    onError: () => undefined,
  });
  cancel();
  await flush();
  expect(camera.getUserMedia).not.toHaveBeenCalled();
});

test("a scan leaves no frame pixels behind once it stops", async () => {
  camera = installRecoveryQrCamera("unrelated QR");
  const onDecode = mock(() => false);
  cancel = startRecoveryKeyCamera(document.createElement("video"), {
    onDecode,
    onError: () => undefined,
  });
  await flush();
  expect(onDecode).toHaveBeenCalled();
  expect(camera.canvases.length).toBeGreaterThan(0);
  for (const canvas of camera.canvases) {
    expect(canvas.width * canvas.height).toBeGreaterThan(0);
  }
  cancel();
  expect(camera.readFrames.length).toBeGreaterThan(0);
  for (const frame of camera.readFrames) {
    expect(frame.data.some((value) => value !== 0)).toBe(false);
  }
  for (const canvas of camera.canvases) {
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  }
});

test("missing camera support preserves manual recovery", async () => {
  camera = installRecoveryQrCamera("recovery test");
  Object.defineProperty(Navigator.prototype, "mediaDevices", {
    configurable: true,
    get: () => undefined,
  });
  const onError = mock(() => undefined);
  cancel = startRecoveryKeyCamera(document.createElement("video"), {
    onDecode: () => true,
    onError,
  });
  expect(onError).toHaveBeenCalledWith(
    expect.stringContaining("browser or device settings"),
  );
  expect(camera.getUserMedia).not.toHaveBeenCalled();
});
