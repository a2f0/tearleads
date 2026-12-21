import { expect, test } from "bun:test";
import { emptySessionSnapshot, mergeSessionContext } from "./sessionContext";
import {
  acknowledgeSessionRoot,
  restoreSessionRoots,
  sessionDocumentContainerId,
  sessionRootsContext,
} from "./sessionRootAuthority";

const verified = {
  organizationId: "org-1",
  rootContainerId: "own-root",
  signingFingerprint: "alice",
  userId: "user-alice",
};
const acknowledged = { ...verified, confirmed: true } as const;

test("roots of an earlier identity are neither compared nor kept", () => {
  const earlier = [
    { ...acknowledged, rootContainerId: "a", userId: "user-bob" },
    {
      ...acknowledged,
      organizationId: "org-2",
      userId: "user-bob",
    },
  ];
  expect(acknowledgeSessionRoot(earlier, verified)).toEqual({
    contradicted: null,
    rootAcknowledgments: [acknowledged],
  });
  expect(
    acknowledgeSessionRoot(earlier, { ...verified, rootContainerId: null })
      .rootAcknowledgments,
  ).toEqual([]);
});

test("a host cannot restore a root as confirmed", () => {
  const { signingFingerprint, userId } = verified;
  expect(
    restoreSessionRoots([], [acknowledged], signingFingerprint, userId),
  ).toEqual([verified]);
});

test("a repeated answer changes nothing", () => {
  const known = [acknowledged];
  expect(acknowledgeSessionRoot(known, verified).rootAcknowledgments).toBe(
    known,
  );
});

test("only sessionRootsContext commits confirmed roots into a session", () => {
  const { signingFingerprint, userId } = verified;
  const base = {
    ...emptySessionSnapshot(),
    defaultOrganizationId: verified.organizationId,
    organizationId: verified.organizationId,
    userId,
  };
  const publicRestore = mergeSessionContext(
    base,
    { rootAcknowledgments: [acknowledged] },
    signingFingerprint,
  );
  expect(
    sessionDocumentContainerId(publicRestore, signingFingerprint),
  ).toBeNull();
  const engineContext = sessionRootsContext(base, {
    localRoot: { containerId: null, signingFingerprint },
    rootAcknowledgments: [acknowledged],
  });
  const confirmed = mergeSessionContext(
    base,
    engineContext,
    signingFingerprint,
  );
  expect(sessionDocumentContainerId(confirmed, signingFingerprint)).toBe(
    verified.rootContainerId,
  );
});
