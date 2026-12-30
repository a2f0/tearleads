import { describe, expect, test } from "bun:test";
import {
  beginAccessRead,
  createAccessReadTestEngine,
  registerAccessReadCredentialTests,
} from "./engineAccessRead.testFixtures";
import {
  buildVerifiedDocumentInfoRemoteDetails,
  runEngineReadDocumentAccess,
} from "./engineDocumentAccess";

const OPERATION = "readDocumentAccess";
const invoke = (
  client: Parameters<typeof runEngineReadDocumentAccess>[0],
  signal?: AbortSignal,
) => runEngineReadDocumentAccess(client, "doc-1", { signal });

const PATH = {
  containerId: "folder-1",
  containerKeyEpoch: 2,
  containerKeyEpochId: "epoch-2",
  leafManifestHash: "manifest-hash",
  organizationId: "org-1",
  pathLength: 2,
};

const BINDING = {
  bindingId: "bind-1",
  blobId: "blob-1",
  slotId: "photo",
};

const READ = {
  activeAttachmentBindings: [BINDING],
  authorizingContainerPaths: [PATH],
  contentKeyEpoch: 3,
  contentKeyTargetCount: 2,
  contentKeyTargetHash: "ck-hash",
  currentManifestHash: "doc-m-2",
  documentContainerManifestHistoryCount: 1,
  documentKekTargetCount: 2,
  documentKeyTargetHash: "dk-hash",
  documentManifestContainerPathCount: 1,
  documentManifestHistoryCount: 1,
  linkedContainerKeyEpochCount: 1,
  linkedContainerManifestCount: 1,
  linkSetManifestHash: "doc-m-2",
  manifestEpoch: 2,
  previousManifestHash: "doc-m-1",
  referencedPrincipalCount: 1,
  status: "read",
};

describe("runEngineReadDocumentAccess", () => {
  test("returns verified document access, paths, and attachment bindings", async () => {
    const engine = createAccessReadTestEngine(OPERATION);
    const { read } = await beginAccessRead(engine, invoke);
    engine.answer(READ);
    const result = await read;
    expect(result).toEqual(READ as Awaited<typeof read>);
    if (result.status !== "read") throw new Error("expected read");
    const remote = buildVerifiedDocumentInfoRemoteDetails({
      access: result,
    });
    expect(remote.activeAttachmentBindings).toEqual([BINDING]);
    expect(remote.authorizingContainerPaths).toEqual([PATH]);
    expect(remote.contentKeyEpoch).toBe(3);
  });

  test("accepts null documentKeyTargetHash for read-only co-linked documents", async () => {
    const engine = createAccessReadTestEngine(OPERATION);
    const { read } = await beginAccessRead(engine, invoke);
    engine.answer({ ...READ, documentKeyTargetHash: null });
    const result = await read;
    expect(result.status).toBe("read");
    if (result.status !== "read") throw new Error("expected read");
    expect(result.documentKeyTargetHash).toBeNull();
  });

  test("preserves verified attachment binder and uploader provenance fields", async () => {
    const engine = createAccessReadTestEngine(OPERATION);
    const { read } = await beginAccessRead(engine, invoke);
    const enrichedBinding = {
      ...BINDING,
      binderDeviceId: "dev-binder",
      binderKeyFingerprint: "fp-binder",
      binderSignedAt: "2026-04-01T12:00:00Z",
      binderUserId: "user-binder",
      previousBindingId: "bind-0",
      uploaderDeviceId: "dev-uploader",
      uploaderKeyFingerprint: "fp-uploader",
      uploaderSignedAt: "2026-04-01T11:59:00Z",
      uploaderUserId: "user-uploader",
    };
    engine.answer({ ...READ, activeAttachmentBindings: [enrichedBinding] });
    const result = await read;
    expect(result.status).toBe("read");
    if (result.status !== "read") throw new Error("expected read");
    expect(result.activeAttachmentBindings).toEqual([enrichedBinding]);
  });

  test("distinguishes unavailable documents from verification failures", async () => {
    const engine = createAccessReadTestEngine(OPERATION);
    const { read } = await beginAccessRead(engine, invoke);
    engine.answer({ status: "unavailable" });
    expect(await read).toEqual({ status: "unavailable" });
  });

  test.each([
    ["no status", { ...READ, status: undefined }],
    ["missing bindings array", { ...READ, activeAttachmentBindings: null }],
    [
      "binding without slotId",
      { ...READ, activeAttachmentBindings: [{ bindingId: "b", blobId: "x" }] },
    ],
    ["missing paths array", { ...READ, authorizingContainerPaths: null }],
    ["non-integer manifestEpoch", { ...READ, manifestEpoch: 1.5 }],
    ["missing contentKeyEpoch", { ...READ, contentKeyEpoch: null }],
  ])("rejects malformed engine answer with %s", async (_name, answer) => {
    const engine = createAccessReadTestEngine(OPERATION);
    const { read } = await beginAccessRead(engine, invoke);
    engine.answer(answer);
    await expect(read).rejects.toThrow();
  });

  registerAccessReadCredentialTests({
    invoke,
    operation: OPERATION,
    validAnswer: READ,
  });
});
