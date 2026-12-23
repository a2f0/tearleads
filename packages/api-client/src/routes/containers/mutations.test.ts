import { expect, test } from "bun:test";
import {
  containerCreateWithMetadataDocument,
  containerMove,
  containerRecite,
  containerRekey,
  containerRevoke,
  containerShare,
} from "./mutations";

test("container mutation client metadata derives from shared operations", () => {
  expect(containerCreateWithMetadataDocument).toMatchObject({
    method: "POST",
    path: "/containers/with-metadata-document",
  });
  expect(containerCreateWithMetadataDocument.isRequest).toBeDefined();
  expect(containerCreateWithMetadataDocument.isResponse).toBeDefined();

  for (const mutation of [
    [containerShare, "share"],
    [containerRevoke, "revoke"],
    [containerRekey, "rekey"],
    [containerMove, "move"],
    [containerRecite, "recite"],
  ] as const) {
    const [metadata, suffix] = mutation;
    expect(metadata.method).toBe("POST");
    expect(metadata.path("container/1")).toBe(
      `/containers/container%2F1/${suffix}`,
    );
    expect(metadata.isRequest).toBeDefined();
    expect(metadata.isResponse).toBeDefined();
  }
});
