import { expect, test } from "bun:test";
import { createDocument } from "@tearleads/loro";
import type { ContainerState } from "../types";
import {
  containerStateMatchesFingerprint,
  containerStructuralStateMatchesFingerprint,
  createContainerStateFingerprint,
  createContainerStructuralStateFingerprint,
} from "./containerStateFingerprint";

async function sampleContainerState(): Promise<ContainerState> {
  const doc = await createDocument(new Uint8Array(32));
  return {
    container: {
      effectiveAccessLevel: "write",
      icon: null,
      id: "container-1",
      localCreatedAt: "2026-01-01T00:00:00.000Z",
      localUpdatedAt: "2026-01-01T00:00:00.000Z",
      metadataDocumentId: "doc-1",
      name: "Untitled",
      organizationId: "org-1",
      parentId: "root-1",
      rootLaneMember: false,
      serverCreatedAt: "2026-01-01T00:00:00.000Z",
      serverUpdatedAt: "2026-01-01T00:00:00.000Z",
      systemSlot: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    doc,
    record: {
      accessEpoch: 1,
      accessStateHash: "hash-1",
      contentKeyBundle: null,
      documentId: "doc-1",
      documentKekTargets: null,
      documentManifestBundle: null,
      id: "container-1",
      lastCommitLsn: null,
      metadataUpdates: "",
      snapshotEndVersion: "",
    },
  };
}

test("structural fingerprint ignores decrypted metadata updates while catching structural changes", async () => {
  const initial = await sampleContainerState();
  const fullFp = createContainerStateFingerprint(initial);
  const structuralFp = createContainerStructuralStateFingerprint(initial);

  const metadataDecrypted: ContainerState = {
    ...initial,
    container: {
      ...initial.container,
      icon: "folder:star",
      localUpdatedAt: "2026-01-01T00:00:05.000Z",
      name: "Projects",
      updatedAt: "2026-01-01T00:00:05.000Z",
    },
    record: {
      ...initial.record,
      lastCommitLsn: "0/100",
      metadataUpdates: "base64-payload",
      snapshotEndVersion: "v1",
    },
  };

  expect(
    containerStateMatchesFingerprint({
      currentState: metadataDecrypted,
      expectedFingerprint: fullFp,
    }),
  ).toBe(false);
  expect(
    containerStructuralStateMatchesFingerprint({
      currentState: metadataDecrypted,
      expectedFingerprint: fullFp,
      expectedStructuralFingerprint: structuralFp,
    }),
  ).toBe(true);

  const reparented: ContainerState = {
    ...metadataDecrypted,
    container: {
      ...metadataDecrypted.container,
      parentId: "other-parent",
    },
  };
  expect(
    containerStructuralStateMatchesFingerprint({
      currentState: reparented,
      expectedFingerprint: fullFp,
      expectedStructuralFingerprint: structuralFp,
    }),
  ).toBe(false);
});
